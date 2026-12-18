// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func texts(problems []Problem) string {
	out := make([]string, len(problems))
	for i, p := range problems {
		out[i] = p.Text
	}
	return strings.Join(out, "\n")
}

func TestParseKeepsGoodEntriesAndNamesTheRest(t *testing.T) {
	f, problems := Parse([]byte(`
actions:
  - name: Grafana
    kinds: [Deployment]
    url: https://grafana.example.com/d/abc?var-app={name}
  - name: stern
    kinds: ["*"]
    command: stern -n {namespace} {name}
  - name: Both
    kinds: [Pod]
    url: https://x
    command: ls
  - name: Script
    kinds: [Pod]
    url: javascript:alert(1)
  - kinds: [Pod]
    url: https://nameless
columns:
  - kind: Certificate.cert-manager.io
    name: Issuer
    path: .spec.issuerRef.name
  - kind: Pod
    name: Bad
    path: spec.nodeName
aliases:
  cert: certificates.cert-manager.io
  "bad alias": pods
`))
	if len(f.Actions) != 2 || f.Actions[0].Name != "Grafana" || f.Actions[1].Command == "" {
		t.Errorf("actions: %+v", f.Actions)
	}
	if len(f.Columns) != 1 || f.Columns[0].Path != ".spec.issuerRef.name" {
		t.Errorf("columns: %+v", f.Columns)
	}
	if len(f.Aliases) != 1 || f.Aliases["cert"] == "" {
		t.Errorf("aliases: %+v", f.Aliases)
	}
	joined := texts(problems)
	for _, want := range []string{`action "Both": needs either url or command`, `action "Script": url must start with`, "actions[4]: needs a name", "columns[1]: path must start with a dot", `alias "bad alias"`} {
		if !strings.Contains(joined, want) {
			t.Errorf("problems lack %q:\n%s", want, joined)
		}
	}
	// Each problem is on the line of its entry.
	lines := map[string]int{`action "Both"`: 9, `action "Script"`: 15, "actions[4]": 16, "columns[1]": 24, `alias "bad alias"`: 27}
	for _, p := range problems {
		for prefix, line := range lines {
			if strings.HasPrefix(p.Text, prefix) && p.Line != line {
				t.Errorf("%q is on line %d, want %d", p.Text, p.Line, line)
			}
		}
	}
}

// An alias names one kind, as the docs say; a namespace in it would make
// an alias the palette never finds.
func TestParseRejectsAnAliasWithANamespace(t *testing.T) {
	f, problems := Parse([]byte("aliases:\n  dp: deployments\n  vfy: pods kg-mail\n"))
	if len(f.Aliases) != 1 || f.Aliases["dp"] != "deployments" {
		t.Errorf("aliases: %+v", f.Aliases)
	}
	want := `alias "vfy": "pods kg-mail" isn't one kind; name only the kind, and type the namespace after the alias (:vfy kg-mail)`
	if len(problems) != 1 || problems[0].Text != want || problems[0].Line != 3 {
		t.Errorf("problems = %+v, want %q on line 3", problems, want)
	}
}

func TestParseRejectsUnknownFieldsOnTheirLine(t *testing.T) {
	_, problems := Parse([]byte("aliases:\n  dp: deployments\nactoins: []\n"))
	if len(problems) != 1 || problems[0].Text != `unknown key "actoins"` || problems[0].Line != 3 {
		t.Errorf("a misspelled key should be a problem on line 3: %+v", problems)
	}
	_, problems = Parse([]byte("actions:\n  - name: x\n    kinds: [Pod]\n    command: ls\n    keys: Shift-L\n"))
	if len(problems) != 1 || problems[0].Line != 5 {
		t.Errorf("a misspelled key in an action: %+v", problems)
	}
	_, problems = Parse([]byte("hotkeys:\n  Shift-1:\n    comand: :dp\n"))
	if len(problems) != 1 || !strings.Contains(problems[0].Text, "comand") {
		t.Errorf("a misspelled key in a hotkey: %+v", problems)
	}
}

func TestParseSaysWhereTheYAMLBreaks(t *testing.T) {
	_, problems := Parse([]byte("actions:\n  - name: x\n   kinds: [Pod]\n"))
	if len(problems) != 1 || problems[0].Line != 3 {
		t.Fatalf("a syntax error should name its line: %+v", problems)
	}
	// yaml.v3 says line 2, where the links list starts; the mistake is on 4.
	_, problems = Parse([]byte("links:\n  - label: a\n    url: https://a.example.com\n hotkeys: {}\npanels: []\n"))
	if len(problems) != 1 || problems[0].Line != 4 {
		t.Errorf("a mistake inside a block is on its own line: %+v", problems)
	}
	// A list over several lines is cut off halfway on the way there; the
	// line is still the mistake's.
	_, problems = Parse([]byte("actions:\n  - name: x\n    kinds: [Pod,\n      Service]\n    url: https://x.example.com\n   key: K\n"))
	if len(problems) != 1 || problems[0].Line != 6 {
		t.Errorf("a mistake after a list over several lines: %+v", problems)
	}
	_, problems = Parse([]byte("actions:\n  - name: x\n    kinds: Pod\n    command: [ls]\n"))
	if len(problems) != 1 || !strings.Contains(problems[0].Text, "must be text") || problems[0].Line != 4 {
		t.Errorf("a list where text goes: %+v", problems)
	}
}

func TestParseKeysAndHotkeys(t *testing.T) {
	f, problems := Parse([]byte(`
actions:
  - name: Tail
    kinds: Deployment
    command: stern {name}
    key: shift-t
  - name: Bad key
    kinds: [Pod]
    command: ls
    key: Hyper-K
hotkeys:
  shift-1: dp
  Shift-2: ":po kube-system"
  ctrl+shift+k:
    command: ":svc"
    description: Services
  Shift-Tab: ":no"
  "Shift-3": ":"
  SHIFT-1: ":deploy"
`))
	if len(f.Actions) != 1 || f.Actions[0].Key != "Shift-T" || len(f.Actions[0].Kinds) != 1 || f.Actions[0].Kinds[0] != "Deployment" {
		t.Errorf("actions: %+v", f.Actions)
	}
	want := map[string]Hotkey{
		"Shift-1":      {Command: ":deploy"},
		"Shift-2":      {Command: ":po kube-system"},
		"Ctrl-Shift-K": {Command: ":svc", Description: "Services"},
	}
	if len(f.Hotkeys) != len(want) {
		t.Errorf("hotkeys: %+v", f.Hotkeys)
	}
	for k, h := range want {
		got, ok := f.Hotkeys[k]
		if !ok || got.Command != h.Command || got.Description != h.Description {
			t.Errorf("hotkey %s: %+v, want %+v", k, got, h)
		}
	}
	joined := texts(problems)
	for _, want := range []string{`action "Bad key": key "Hyper-K"`, `hotkey "Shift-Tab"`, `hotkey "Shift-3": needs a command`, `hotkey "shift-1": the same key as "SHIFT-1"`} {
		if !strings.Contains(joined, want) {
			t.Errorf("problems lack %q:\n%s", want, joined)
		}
	}
}

func TestParseLinksPanelsAndOrigins(t *testing.T) {
	f, problems := Parse([]byte(`
allowedOrigins:
  - https://Grafana.example.com:443/
  - http://localhost:3000
  - https://*.example.com
  - https://grafana.example.com
  - "https://a.example.com; script-src *"
links:
  - label: Argo CD
    url: https://argocd.example.com/applications
    icon: git
  - label: Loki
    url: https://grafana.example.com/explore?var-ns={namespace}
    icon: lamp
  - label: Bad
    url: ftp://x
  - label: With labels
    url: https://x.example.com
    when:
      labels: app=web
panels:
  - name: CPU
    kinds: [Deployment]
    iframe: https://grafana.example.com/d-solo/abc/app?var-ns={namespace}&var-app={name}&panelId=2
    height: 320
  - name: Elsewhere
    kinds: [Deployment]
    iframe: https://evil.example.com/x
  - name: Host placeholder
    kinds: [Pod]
    iframe: https://{context}.grafana.example.com/x
  - name: Owner
    kinds: ["*"]
    fields:
      - name: Team
        path: .metadata.labels.team
  - name: Both
    kinds: [Pod]
    iframe: https://grafana.example.com/x
    fields:
      - name: Node
        path: .spec.nodeName
  - name: Tall
    kinds: [Pod]
    iframe: http://localhost:3000/x
    height: 5000
`))
	if got := strings.Join(f.AllowedOrigins, " "); got != "https://grafana.example.com http://localhost:3000" {
		t.Errorf("origins: %q", got)
	}
	if len(f.Links) != 1 || f.Links[0].Label != "Argo CD" {
		t.Errorf("links: %+v", f.Links)
	}
	if len(f.Panels) != 2 || f.Panels[0].Name != "CPU" || f.Panels[1].Name != "Owner" {
		t.Errorf("panels: %+v", f.Panels)
	}
	joined := texts(problems)
	for _, want := range []string{
		`allowedOrigins[2]: "https://*.example.com" needs a host name`,
		`allowedOrigins[4]`,
		`link "Loki": icon must be one of`,
		`link "Bad": url must start with`,
		`link "With labels": when.labels needs an object`,
		`panel "Elsewhere": https://evil.example.com isn't in allowedOrigins`,
		`panel "Host placeholder": iframe can't have placeholders in its host`,
		`panel "Both": needs either iframe or fields`,
		`panel "Tall": height must be between`,
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("problems lack %q:\n%s", want, joined)
		}
	}
	for _, p := range problems {
		if p.Line == 0 {
			t.Errorf("%q has no line", p.Text)
		}
	}
}

func TestParseWhen(t *testing.T) {
	f, problems := Parse([]byte(`
actions:
  - name: Prod only
    kinds: [Deployment]
    url: https://x.example.com
    when:
      contexts: "prod-*"
      namespaces: [payments, "team-*"]
      labels: app.kubernetes.io/part-of=shop,tier in (web, api)
  - name: Bad selector
    kinds: [Pod]
    url: https://x.example.com
    when:
      labels: "app in web"
  - name: Empty
    kinds: [Pod]
    url: https://x.example.com
    when:
      contexts: [""]
columns:
  - kind: Pod
    name: Node
    path: .spec.nodeName
    when:
      kinds: [Pod]
hotkeys:
  Shift-9:
    command: ":dp"
    when:
      contexts: [kind-*]
`))
	if len(f.Actions) != 1 || f.Actions[0].When == nil || len(f.Actions[0].When.Contexts) != 1 || len(f.Actions[0].When.Namespaces) != 2 {
		t.Errorf("actions: %+v", f.Actions)
	}
	if len(f.Columns) != 1 || f.Hotkeys["Shift-9"].When == nil {
		t.Errorf("columns %+v, hotkeys %+v", f.Columns, f.Hotkeys)
	}
	joined := texts(problems)
	for _, want := range []string{`action "Bad selector": when.labels isn't a label selector`, `action "Empty": when.contexts has an empty item`} {
		if !strings.Contains(joined, want) {
			t.Errorf("problems lack %q:\n%s", want, joined)
		}
	}
}

func TestNormalizeOrigin(t *testing.T) {
	for in, want := range map[string]string{
		"https://Grafana.Example.com":     "https://grafana.example.com",
		"https://grafana.example.com:443": "https://grafana.example.com",
		"http://localhost:80/":            "http://localhost",
		"http://127.0.0.1:3000":           "http://127.0.0.1:3000",
	} {
		if got, err := NormalizeOrigin(in); err != nil || got != want {
			t.Errorf("NormalizeOrigin(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"grafana.example.com", "https://user@x.example.com", "https://x.example.com/d", "https://x.example.com?q", "javascript:alert(1)", "https://[::1]", "https://x.example.com:99999", "https://exa mple.com"} {
		if got, err := NormalizeOrigin(bad); err == nil {
			t.Errorf("NormalizeOrigin(%q) = %q, want an error", bad, got)
		}
	}
}

func TestStoreReadsTheFileAgainWhenItChanges(t *testing.T) {
	old := recheckAfter
	recheckAfter = 0
	defer func() { recheckAfter = old }()

	path := filepath.Join(t.TempDir(), "extensions.yaml")
	s := NewStore(path)
	if got := s.Get(); got.Found || got.Path != path {
		t.Fatalf("no file yet: %+v", got)
	}
	if err := os.WriteFile(path, []byte("aliases:\n  dp: deployments\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := s.Get(); !got.Found || got.Aliases["dp"] != "deployments" {
		t.Fatalf("after writing: %+v", got)
	}
	// A later write with a new time shows up.
	if err := os.WriteFile(path, []byte("aliases:\n  dp: deployments\n  cm: configmaps\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	later := time.Now().Add(time.Second)
	if err := os.Chtimes(path, later, later); err != nil {
		t.Fatal(err)
	}
	if got := s.Get(); len(got.Aliases) != 2 {
		t.Fatalf("after changing: %+v", got)
	}
}
