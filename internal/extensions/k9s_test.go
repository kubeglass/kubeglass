// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// The files in testdata/k9s are k9s's own examples: plugins from its
// repository's plugins folder and README, hotkeys and aliases from the
// README. Tests read them there, never from the user's k9s folder.

func TestK9sDirsInK9sOrder(t *testing.T) {
	env := map[string]string{"K9S_CONFIG_DIR": "/k9s", "XDG_CONFIG_HOME": "/xdg"}
	got := K9sDirs(func(k string) string { return env[k] }, "/home/me", "darwin")
	want := []string{"/k9s", filepath.FromSlash("/xdg/k9s"), filepath.FromSlash("/home/me/.config/k9s"), filepath.FromSlash("/home/me/Library/Application Support/k9s")}
	if !slices.Equal(got, want) {
		t.Errorf("K9sDirs = %v, want %v", got, want)
	}
	got = K9sDirs(func(string) string { return "" }, "/home/me", "linux")
	if !slices.Equal(got, []string{filepath.FromSlash("/home/me/.config/k9s")}) {
		t.Errorf("on Linux without variables: %v", got)
	}
}

func TestFindK9sTakesTheFirstFolderWithItsFiles(t *testing.T) {
	empty, second := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(second, "aliases.yaml"), []byte("aliases: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := FindK9s([]string{filepath.Join(empty, "missing"), empty, second}); got != second {
		t.Errorf("FindK9s = %q, want %q", got, second)
	}
	if got := FindK9s([]string{empty}); got != "" {
		t.Errorf("no files: %q", got)
	}
}

func entry(t *testing.T, imp K9sImport, source, name string) K9sEntry {
	t.Helper()
	for _, e := range imp.Entries {
		if e.Source == source && e.Name == name {
			return e
		}
	}
	t.Fatalf("no entry %s %s in %+v", source, name, imp.Entries)
	return K9sEntry{}
}

func action(t *testing.T, f File, name string) Action {
	t.Helper()
	for _, a := range f.Actions {
		if a.Name == name {
			return a
		}
	}
	t.Fatalf("no action %q in %+v", name, f.Actions)
	return Action{}
}

func TestImportK9sMapsItsOwnExamples(t *testing.T) {
	imp := ImportK9s("testdata/k9s", File{})
	for _, f := range imp.Files {
		if !f.Found || f.Problem != "" {
			t.Errorf("file %+v", f)
		}
	}

	// Plugins that map.
	fred := action(t, imp.Add, "Pod logs")
	if fred.Command != "kubectl logs -f {name} -n {namespace} --context {context}" || fred.Key != "Ctrl-L" || !slices.Equal(fred.Kinds, []string{"pods"}) {
		t.Errorf("fred: %+v", fred)
	}
	if e := entry(t, imp, "plugins.yaml", "fred"); e.Status != K9sMaps || !strings.Contains(e.Result, "command: kubectl logs -f {name}") {
		t.Errorf("fred's entry: %+v", e)
	}
	if jq := action(t, imp.Add, "Logs (jq)"); jq.Command != "kubectl jq {name} {namespace} {context}" || jq.Key != "Ctrl-J" {
		t.Errorf("jqlogs: %+v", jq)
	}
	// In the containers view $NAME is the container and $POD the pod.
	var loki []Action
	for _, a := range imp.Add.Actions {
		if a.Name == "loki fmt" {
			loki = append(loki, a)
		}
	}
	if len(loki) != 2 {
		t.Fatalf("loki: %+v", loki)
	}
	if loki[0].Command != `logcli query '{ namespace = "{namespace}", pod = "{name}", container = "{container}" }' -f` || loki[0].Key != "Shift-L" {
		t.Errorf("loki-container: %+v", loki[0])
	}
	if e := entry(t, imp, "plugins.yaml", "loki-container"); e.Status != K9sChanged || !strings.Contains(strings.Join(e.Notes, " "), "{container}") {
		t.Errorf("loki-container's entry: %+v", e)
	}
	// loki-pods wants Shift-L on pods too, which loki-container has.
	if loki[1].Command != `logcli query '{ namespace = "{namespace}", pod = "{name}" }' -f` || loki[1].Key != "" {
		t.Errorf("loki-pods: %+v", loki[1])
	}
	if e := entry(t, imp, "plugins.yaml", "loki-pods"); e.Status != K9sChanged || !strings.Contains(strings.Join(e.Notes, " "), "Shift-L") {
		t.Errorf("loki-pods' entry: %+v", e)
	}
	// get-all on namespaces takes g; on every kind it can't have it too.
	ns := entry(t, imp, "plugins.yaml", "get-all-namespace")
	other := entry(t, imp, "plugins.yaml", "get-all-other")
	if ns.Status != K9sMaps || other.Status != K9sChanged {
		t.Errorf("get-all: %+v / %+v", ns, other)
	}
	if !strings.Contains(ns.Result, `command: sh -c 'kubectl get-all --context {context} -n {name} | less -K'`) || !strings.Contains(ns.Result, "key: G") {
		t.Errorf("get-all-namespace: %s", ns.Result)
	}

	// Plugins that don't.
	for name, why := range map[string]string{
		"stern":         "$FILTER",
		"helm-values":   "helm isn't a kind",
		"dive":          "$COL-IMAGE",
		"toggleCronjob": "$!COL-SUSPEND",
		"watch-events":  "${RESOURCE_GROUP:+.RESOURCE_GROUP}",
		"debug":         "inputs",
	} {
		e := entry(t, imp, "plugins.yaml", name)
		if e.Status != K9sSkipped || !strings.Contains(strings.Join(e.Notes, " "), why) {
			t.Errorf("%s: %+v, want skipped for %q", name, e, why)
		}
	}

	// Hotkeys.
	// dp is k9s's own name for deployments.
	if got := imp.Add.Hotkeys["Shift-1"]; got.Command != ":deployments" || got.Description != "View deployments" {
		t.Errorf("Shift-1: %+v", got)
	}
	if e := entry(t, imp, "hotkeys.yaml", "shift-1"); e.Status != K9sChanged {
		t.Errorf("shift-1: %+v", e)
	}
	if got := imp.Add.Hotkeys["Shift-0"]; got.Command != ":pods" {
		t.Errorf("Shift-0: %+v", got)
	}
	// KubeGlass's palette has :xray, which takes no kind after it.
	if e := entry(t, imp, "hotkeys.yaml", "shift-2"); e.Status != K9sChanged || !strings.Contains(strings.Join(e.Notes, " "), `"deploy" is left out`) {
		t.Errorf("shift-2 opens xray: %+v", e)
	}
	if got := imp.Add.Hotkeys["Shift-2"]; got.Command != ":xray" {
		t.Errorf("Shift-2: %+v", got)
	}
	if e := entry(t, imp, "hotkeys.yaml", "shift-s"); e.Status != K9sSkipped {
		t.Errorf("shift-s uses variables: %+v", e)
	}

	// Aliases.
	if imp.Add.Aliases["pp"] != "pods" || imp.Add.Aliases["crb"] != "clusterrolebindings.rbac.authorization.k8s.io" {
		t.Errorf("aliases: %+v", imp.Add.Aliases)
	}
	if e := entry(t, imp, "aliases.yaml", "fred"); e.Status != K9sSkipped {
		t.Errorf("fred takes arguments: %+v", e)
	}

	// What maps is a valid extensions file.
	merged, err := Merge(nil, imp.Add)
	if err != nil {
		t.Fatal(err)
	}
	f, problems := Parse(merged)
	if len(problems) > 0 {
		t.Fatalf("the imported file has mistakes: %+v\n%s", problems, merged)
	}
	if len(f.Actions) != len(imp.Add.Actions) || len(f.Hotkeys) != 3 || len(f.Aliases) != 2 {
		t.Errorf("parsed back: %+v", f)
	}
}

func TestImportK9sLeavesOutWhatTheFileHas(t *testing.T) {
	existing, _ := Parse([]byte(`
actions:
  - name: Pod logs
    kinds: [pods]
    command: kubectl logs -f {name} -n {namespace} --context {context}
  - name: Mine
    kinds: [pods]
    command: echo {name}
    key: Ctrl-J
hotkeys:
  Shift-1: ":deploy"
aliases:
  pp: pods
`))
	imp := ImportK9s("testdata/k9s", existing)
	for source, name := range map[string]string{"plugins.yaml": "fred", "hotkeys.yaml": "shift-1", "aliases.yaml": "pp"} {
		if e := entry(t, imp, source, name); e.Status != K9sExists {
			t.Errorf("%s %s: %+v, want exists", source, name, e)
		}
	}
	if jq := action(t, imp.Add, "Logs (jq)"); jq.Key != "" {
		t.Errorf("Ctrl-J is Mine's on pods: %+v", jq)
	}
}

func TestImportK9sSaysWhatItCouldntRead(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "plugins.yaml"), []byte("plugins: [\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	imp := ImportK9s(dir, File{})
	if len(imp.Files) != 3 || !imp.Files[0].Found || imp.Files[0].Problem == "" || imp.Files[1].Found || imp.Files[2].Found {
		t.Errorf("files: %+v", imp.Files)
	}
}

func TestMapK9sArg(t *testing.T) {
	for in, want := range map[string]string{
		"$NAME":                    "{name}",
		"${NAME}-example":          "{name}-example",
		"-n=$NAMESPACE":            "-n={namespace}",
		`echo "$a" $HOME`:          `echo "$a" $HOME`,
		"$RESOURCE_NAME/$NAME":     "{resource}/{name}",
		"$COL-NAME":                "{name}",
		"--kubeconfig $KUBECONFIG": "--kubeconfig $KUBECONFIG",
	} {
		got, missing, _ := mapK9sArg(in, false)
		if got != want || len(missing) > 0 {
			t.Errorf("mapK9sArg(%q) = %q, %v; want %q", in, got, missing, want)
		}
	}
	if got, _, _ := mapK9sArg("$POD/$NAME", true); got != "{name}/{container}" {
		t.Errorf("in the containers view: %q", got)
	}
	for _, in := range []string{"$CLUSTER", "$USER", "$FILTER", "${COL-%CPU/L}", "$INPUT_IMAGE", "$POD"} {
		if _, missing, _ := mapK9sArg(in, false); len(missing) != 1 {
			t.Errorf("%s should have no placeholder: %v", in, missing)
		}
	}
}

func TestShellWords(t *testing.T) {
	got := shellWords([]string{"sh", "-c", "kubectl get-all -n {name} | less -K", "it's"})
	if got != `sh -c 'kubectl get-all -n {name} | less -K' 'it'\''s'` {
		t.Errorf("shellWords = %s", got)
	}
}

func TestK9sHotkeysOpenThePalettesViews(t *testing.T) {
	dir := t.TempDir()
	hotkeys := `hotKeys:
  shift-3: {shortCut: Shift-3, command: hm}
  shift-4: {shortCut: Shift-4, command: pulses}
  shift-5: {shortCut: Shift-5, command: ctx prod}
  shift-6: {shortCut: Shift-6, command: users}
`
	if err := os.WriteFile(filepath.Join(dir, "hotkeys.yaml"), []byte(hotkeys), 0o600); err != nil {
		t.Fatal(err)
	}
	imp := ImportK9s(dir, File{})
	for key, want := range map[string]string{"Shift-3": ":helm", "Shift-4": ":pulses", "Shift-5": ":ctx prod"} {
		if got := imp.Add.Hotkeys[key].Command; got != want {
			t.Errorf("%s: %q, want %q", key, got, want)
		}
	}
	if e := entry(t, imp, "hotkeys.yaml", "shift-6"); e.Status != K9sSkipped {
		t.Errorf("users isn't in KubeGlass's palette: %+v", e)
	}
}

func TestK9sHotkeysKeepThePalettesWords(t *testing.T) {
	dir := t.TempDir()
	hotkeys := `hotKeys:
  a: {shortCut: Shift-A, command: pulses}
  b: {shortCut: Shift-B, command: contexts prod}
  c: {shortCut: Shift-C, command: deployment}
  d: {shortCut: Shift-D, command: portforward}
  e: {shortCut: Shift-E, command: ep}
  f: {shortCut: Shift-F, command: dp}
  g: {shortCut: Shift-G, command: charts}
  h: {shortCut: Shift-H, command: ev}
`
	if err := os.WriteFile(filepath.Join(dir, "hotkeys.yaml"), []byte(hotkeys), 0o600); err != nil {
		t.Fatal(err)
	}
	imp := ImportK9s(dir, File{})
	for _, c := range []struct {
		name, key, want string
		status          string
	}{
		{"a", "Shift-A", ":pulses", K9sMaps},
		{"b", "Shift-B", ":contexts prod", K9sMaps},
		{"c", "Shift-C", ":deployment", K9sMaps},
		{"d", "Shift-D", ":portforward", K9sMaps},
		// Endpoints comes from discovery; the palette finds :ep where the cluster has it.
		{"e", "Shift-E", ":ep", K9sMaps},
		// dp is k9s's own name.
		{"f", "Shift-F", ":deployments", K9sChanged},
		// k9s's :charts is its Helm releases; the palette's is the chart catalog.
		{"g", "Shift-G", ":helm", K9sChanged},
		{"h", "Shift-H", ":ev", K9sMaps},
	} {
		if got := imp.Add.Hotkeys[c.key].Command; got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
		if e := entry(t, imp, "hotkeys.yaml", c.name); e.Status != c.status {
			t.Errorf("%s: %+v, want %s", c.name, e, c.status)
		}
	}
}

// webWords reads the words the palette's ":" knows from the web sources:
// the pages in colon.ts and the built-in kinds in builtin.ts.
func webWords(t *testing.T) map[string]bool {
	t.Helper()
	read := func(path string) string {
		b, err := os.ReadFile(filepath.Join("..", "..", "web", "src", filepath.FromSlash(path)))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	quoted := regexp.MustCompile(`"([^"]+)"`)
	words := map[string]bool{}
	add := func(list string) {
		for _, m := range quoted.FindAllStringSubmatch(list, -1) {
			words[m[1]] = true
		}
	}
	pages := regexp.MustCompile(`page\(\[([^\]]*)\]`).FindAllStringSubmatch(read("components/command-palette/colon.ts"), -1)
	if len(pages) < 20 {
		t.Fatalf("found %d page commands in colon.ts; has its syntax changed?", len(pages))
	}
	for _, m := range pages {
		add(m[1])
	}
	resource := regexp.MustCompile(`resource: "([^"]+)", kind: "([^"]+)"`)
	short := regexp.MustCompile(`shortNames: \[([^\]]*)\]`)
	kinds := 0
	for _, line := range strings.Split(read("kinds/builtin.ts"), "\n") {
		m := resource.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		kinds++
		words[m[1]] = true
		words[strings.ToLower(m[2])] = true
		if s := short.FindStringSubmatch(line); s != nil {
			add(s[1])
		}
	}
	if kinds < 30 {
		t.Fatalf("found %d kinds in builtin.ts; has its syntax changed?", kinds)
	}
	return words
}

func TestPaletteWordsMatchTheWeb(t *testing.T) {
	web := webWords(t)
	for w := range web {
		if !paletteWords[w] {
			t.Errorf("the palette knows :%s, but paletteWords doesn't", w)
		}
	}
	for w := range paletteWords {
		if !web[w] {
			t.Errorf("paletteWords has %s, which the palette doesn't know", w)
		}
	}
}

func TestK9sWordsAreThePalettes(t *testing.T) {
	for view, to := range k9sPaletteViews {
		if !paletteWords[to] {
			t.Errorf("k9s's :%s maps to :%s, which the palette doesn't know", view, to)
		}
		// The same word means the same here, but for :charts (k9s's Helm releases, the palette's chart catalog).
		if paletteWords[view] && view != to && view != "charts" {
			t.Errorf("k9s's :%s maps to :%s, but the palette has :%s", view, to, view)
		}
	}
	for name, kind := range k9sScopeKinds {
		if !paletteWords[kind] {
			t.Errorf("k9s's %s is the kind %s, which the palette doesn't know", name, kind)
		}
	}
	for w := range paletteTakesName {
		if !paletteWords[w] {
			t.Errorf("paletteTakesName has %s, which the palette doesn't know", w)
		}
	}
}
