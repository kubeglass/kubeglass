// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"sigs.k8s.io/yaml"
)

// k9s keeps plugins, hotkeys and aliases in these files of its
// configuration folder.
const (
	k9sPlugins = "plugins.yaml"
	k9sHotkeys = "hotkeys.yaml"
	k9sAliases = "aliases.yaml"
)

// K9sDirs are the folders k9s may keep its configuration in, in the order
// k9s looks: $K9S_CONFIG_DIR, $XDG_CONFIG_HOME/k9s, ~/.config/k9s, and on
// macOS ~/Library/Application Support/k9s.
func K9sDirs(getenv func(string) string, home, goos string) []string {
	var dirs []string
	add := func(d string) {
		if d != "" && !slices.Contains(dirs, d) {
			dirs = append(dirs, d)
		}
	}
	add(getenv("K9S_CONFIG_DIR"))
	if x := getenv("XDG_CONFIG_HOME"); x != "" {
		add(filepath.Join(x, "k9s"))
	}
	if home != "" {
		add(filepath.Join(home, ".config", "k9s"))
		if goos == "darwin" {
			add(filepath.Join(home, "Library", "Application Support", "k9s"))
		}
	}
	return dirs
}

// K9sFile is one of k9s's files, as an import found it.
type K9sFile struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Found bool   `json:"found"`
	// Problem is why it couldn't be read.
	Problem string `json:"problem,omitempty"`
}

// What an import did with an entry of k9s's files.
const (
	K9sMaps    = "maps"    // imported as k9s has it
	K9sChanged = "changed" // imported, with the differences in Notes
	K9sSkipped = "skipped" // not imported, for the reasons in Notes
	K9sExists  = "exists"  // the extensions file has it already
)

// K9sEntry is a plugin, hotkey or alias of k9s and what it became.
type K9sEntry struct {
	// Source is the file it came from: plugins.yaml, hotkeys.yaml or aliases.yaml.
	Source string `json:"source"`
	// Name is its name in that file.
	Name   string   `json:"name"`
	Status string   `json:"status"`
	Notes  []string `json:"notes,omitempty"`
	// Result is what the extensions file gets, as YAML.
	Result string `json:"result,omitempty"`
}

// K9sImport is what importing k9s's configuration would add.
type K9sImport struct {
	// Dir is the folder read; Looked are all the folders tried.
	Dir     string     `json:"dir"`
	Looked  []string   `json:"looked"`
	Files   []K9sFile  `json:"files"`
	Entries []K9sEntry `json:"entries"`
	// Add is what maps, to merge into the extensions file.
	Add File `json:"-"`
}

// FindK9s returns the first of dirs that has any of k9s's three files, or
// "" when none does.
func FindK9s(dirs []string) string {
	for _, d := range dirs {
		for _, name := range []string{k9sPlugins, k9sHotkeys, k9sAliases} {
			if info, err := os.Stat(filepath.Join(d, name)); err == nil && info.Mode().IsRegular() {
				return d
			}
		}
	}
	return ""
}

// ImportK9s reads plugins.yaml, hotkeys.yaml and aliases.yaml from dir and
// maps what it can to the extensions file. existing is the file as it is,
// so entries it has already are left out.
func ImportK9s(dir string, existing File) K9sImport {
	imp := K9sImport{Dir: dir}
	have := newExistingIndex(existing)
	for _, name := range []string{k9sPlugins, k9sHotkeys, k9sAliases} {
		path := filepath.Join(dir, name)
		file := K9sFile{Name: name, Path: path}
		data, err := readSmall(path)
		switch {
		case errors.Is(err, fs.ErrNotExist):
		case err != nil:
			file.Found, file.Problem = true, err.Error()
		default:
			file.Found = true
			var perr error
			switch name {
			case k9sPlugins:
				perr = imp.plugins(data, have)
			case k9sHotkeys:
				perr = imp.hotkeys(data, have)
			case k9sAliases:
				perr = imp.aliases(data, have)
			}
			if perr != nil {
				file.Problem = perr.Error()
			}
		}
		imp.Files = append(imp.Files, file)
	}
	return imp
}

func readSmall(path string) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > MaxSize {
		return nil, fmt.Errorf("larger than %d bytes", MaxSize)
	}
	return os.ReadFile(path) //nolint:gosec // G304: one of k9s's files, in a folder K9sDirs names
}

// existingIndex is what the extensions file has, to leave out repeats.
type existingIndex struct {
	actions map[string]bool
	aliases map[string]bool
	hotkeys map[string]bool
	// keys are the actions with each key.
	keys map[string][]Action
}

func newExistingIndex(f File) existingIndex {
	ix := existingIndex{actions: map[string]bool{}, aliases: map[string]bool{}, hotkeys: map[string]bool{}, keys: map[string][]Action{}}
	for _, a := range f.Actions {
		ix.actions[a.Name+"\x00"+a.Command] = true
		if a.Key != "" {
			ix.keys[a.Key] = append(ix.keys[a.Key], a)
		}
	}
	for k := range f.Aliases {
		ix.aliases[k] = true
	}
	for k := range f.Hotkeys {
		ix.hotkeys[k] = true
	}
	return ix
}

// k9sPlugin is an entry of k9s's plugins.yaml.
type k9sPlugin struct {
	ShortCut        string   `json:"shortCut"`
	Description     string   `json:"description"`
	Scopes          []string `json:"scopes"`
	Command         string   `json:"command"`
	Args            []any    `json:"args"`
	Background      bool     `json:"background"`
	Confirm         bool     `json:"confirm"`
	Dangerous       bool     `json:"dangerous"`
	Override        bool     `json:"override"`
	OverwriteOutput bool     `json:"overwriteOutput"`
	Inputs          []any    `json:"inputs"`
	Pipes           []any    `json:"pipes"`
}

// k9sScopeKinds are the names k9s knows views by, as kinds KubeGlass
// knows. k9s's own aliases (dp, sec, jo) aren't Kubernetes short names.
var k9sScopeKinds = map[string]string{
	"po": "pods", "pod": "pods", "pods": "pods",
	"dp": "deployments", "deploy": "deployments", "deployment": "deployments", "deployments": "deployments",
	"sts": "statefulsets", "statefulset": "statefulsets", "statefulsets": "statefulsets",
	"ds": "daemonsets", "daemonset": "daemonsets", "daemonsets": "daemonsets",
	"rs": "replicasets", "replicaset": "replicasets", "replicasets": "replicasets",
	"jo": "jobs", "job": "jobs", "jobs": "jobs",
	"cj": "cronjobs", "cronjob": "cronjobs", "cronjobs": "cronjobs",
	"svc": "services", "service": "services", "services": "services",
	"ing": "ingresses", "ingress": "ingresses", "ingresses": "ingresses",
	"cm": "configmaps", "configmap": "configmaps", "configmaps": "configmaps",
	"sec": "secrets", "secret": "secrets", "secrets": "secrets",
	"sa": "serviceaccounts", "serviceaccount": "serviceaccounts", "serviceaccounts": "serviceaccounts",
	"pvc": "persistentvolumeclaims", "persistentvolumeclaim": "persistentvolumeclaims", "persistentvolumeclaims": "persistentvolumeclaims",
	"pv": "persistentvolumes", "persistentvolume": "persistentvolumes", "persistentvolumes": "persistentvolumes",
	"no": "nodes", "node": "nodes", "nodes": "nodes",
	"ns": "namespaces", "namespace": "namespaces", "namespaces": "namespaces",
	"hpa": "horizontalpodautoscalers", "horizontalpodautoscalers": "horizontalpodautoscalers",
	"np": "networkpolicies", "netpol": "networkpolicies", "networkpolicies": "networkpolicies",
	"crd": "customresourcedefinitions", "crds": "customresourcedefinitions", "customresourcedefinitions": "customresourcedefinitions",
	"cr": "clusterroles", "clusterroles": "clusterroles", "crb": "clusterrolebindings", "clusterrolebindings": "clusterrolebindings",
	"ro": "roles", "roles": "roles", "rb": "rolebindings", "rolebindings": "rolebindings",
	"ev": "events", "events": "events",
}

// paletteWords are the words KubeGlass's palette knows after ":" on every
// cluster: its pages (web/src/components/command-palette/colon.ts) and the
// built-in kinds by resource, lowercase kind and short name
// (web/src/kinds/builtin.ts). TestPaletteWordsMatchTheWeb reads both files,
// so the lists can't drift. Kinds found through discovery (endpoints, a
// CRD's) aren't here, and a hotkey naming one is kept as it is.
var paletteWords = map[string]bool{
	// Pages.
	"q": true, "quit": true, "ctx": true, "context": true, "contexts": true, "events": true, "ev": true, "event": true,
	"apps": true, "applications": true, "helm": true, "releases": true, "catalog": true, "charts": true, "rollouts": true,
	"pulse": true, "pulses": true, "xray": true, "timeline": true, "changes": true, "audit": true, "metrics": true,
	"flaky": true, "restarts": true, "alerts": true, "explorer": true, "promql": true, "checks": true, "popeye": true,
	"rbac": true, "access": true, "certificates": true, "vulnerabilities": true, "vulns": true, "cve": true,
	"images": true, "policy": true, "fleet": true, "clusters": true, "upgrade": true, "pf": true, "portforward": true,
	"portforwards": true, "kinds": true, "api-resources": true, "settings": true, "aliases": true, "alias": true,
	// Built-in kinds.
	"pods": true, "pod": true, "po": true, "deployments": true, "deployment": true, "deploy": true,
	"statefulsets": true, "statefulset": true, "sts": true, "daemonsets": true, "daemonset": true, "ds": true,
	"replicasets": true, "replicaset": true, "rs": true, "jobs": true, "job": true, "cronjobs": true, "cronjob": true, "cj": true,
	"horizontalpodautoscalers": true, "horizontalpodautoscaler": true, "hpa": true,
	"verticalpodautoscalers": true, "verticalpodautoscaler": true, "vpa": true,
	"services": true, "service": true, "svc": true, "ingresses": true, "ingress": true, "ing": true,
	"ingressclasses": true, "ingressclass": true, "networkpolicies": true, "networkpolicy": true, "netpol": true,
	"endpointslices": true, "endpointslice": true,
	"persistentvolumeclaims": true, "persistentvolumeclaim": true, "pvc": true,
	"persistentvolumes": true, "persistentvolume": true, "pv": true, "storageclasses": true, "storageclass": true, "sc": true,
	"csidrivers": true, "csidriver": true, "configmaps": true, "configmap": true, "cm": true, "secrets": true, "secret": true,
	"resourcequotas": true, "resourcequota": true, "quota": true, "limitranges": true, "limitrange": true, "limits": true,
	"poddisruptionbudgets": true, "poddisruptionbudget": true, "pdb": true,
	"priorityclasses": true, "priorityclass": true, "pc": true, "runtimeclasses": true, "runtimeclass": true,
	"serviceaccounts": true, "serviceaccount": true, "sa": true, "roles": true, "role": true,
	"rolebindings": true, "rolebinding": true, "clusterroles": true, "clusterrole": true,
	"clusterrolebindings": true, "clusterrolebinding": true, "nodes": true, "node": true, "no": true,
	"namespaces": true, "namespace": true, "ns": true, "leases": true, "lease": true,
	"mutatingwebhookconfigurations": true, "mutatingwebhookconfiguration": true,
	"validatingwebhookconfigurations": true, "validatingwebhookconfiguration": true,
	"apiservices": true, "apiservice": true,
	"customresourcedefinitions": true, "customresourcedefinition": true, "crd": true, "crds": true,
}

// paletteTakesName are the palette's words that take a name after them:
// ":ctx prod" switches to the cluster prod.
var paletteTakesName = map[string]bool{"ctx": true, "context": true, "contexts": true}

// k9sViews are k9s's views that aren't kinds, which actions can't be on.
var k9sViews = map[string]bool{
	"helm": true, "hm": true, "chart": true, "charts": true, "pulses": true, "pulse": true, "pu": true,
	"xray": true, "x": true, "contexts": true, "context": true, "ctx": true, "users": true, "groups": true,
	"portforwards": true, "portforward": true, "pf": true, "benchmarks": true, "be": true,
	"screendumps": true, "sd": true, "aliases": true, "a": true, "plugins": true, "popeye": true,
	"workloads": true, "wk": true,
}

// k9sPaletteViews are k9s views KubeGlass's palette has too, by the word
// its ":" knows them by: the same word where the palette has it. k9s's
// :charts is its Helm releases, which is :helm here; the palette's :charts
// is the chart catalog.
var k9sPaletteViews = map[string]string{
	"helm": "helm", "hm": "helm", "chart": "helm", "charts": "helm",
	"pulses": "pulses", "pulse": "pulse", "pu": "pulse",
	"xray": "xray", "x": "xray",
	"contexts": "contexts", "context": "context", "ctx": "ctx",
	"portforwards": "portforwards", "portforward": "portforward", "pf": "pf",
	"popeye":  "popeye",
	"aliases": "aliases", "a": "aliases",
}

// k9sVar is a k9s variable in an argument: $NAME, ${NAME}, $COL-NAME,
// ${COL-%CPU/L} or $!COL-SUSPEND.
var k9sVar = regexp.MustCompile(`\$\{([^}]*)\}|\$(!?COL-[A-Za-z0-9_%/-]+|[A-Za-z_][A-Za-z0-9_]*)`)

// k9sNames are k9s's own variables; any other $NAME is the shell's.
var k9sNames = map[string]bool{
	"NAMESPACE": true, "NAME": true, "CONTEXT": true, "CONTAINER": true, "CLUSTER": true, "USER": true,
	"GROUPS": true, "POD": true, "FILTER": true, "KUBECONFIG": true, "RESOURCE_GROUP": true,
	"RESOURCE_VERSION": true, "RESOURCE_NAME": true,
}

// k9sPlaceholder is the placeholder for one of k9s's variables, or "" when
// KubeGlass has none. In the containers view, $NAME is the container and
// $POD the pod.
func k9sPlaceholder(name string, containers bool) string {
	switch name {
	case "NAMESPACE":
		return "{namespace}"
	case "NAME":
		if containers {
			return "{container}"
		}
		return "{name}"
	case "POD":
		if containers {
			return "{name}"
		}
	case "CONTEXT":
		return "{context}"
	case "CONTAINER":
		return "{container}"
	case "RESOURCE_NAME":
		return "{resource}"
	case "RESOURCE_GROUP":
		return "{group}"
	case "RESOURCE_VERSION":
		return "{version}"
	case "COL-NAME":
		if containers {
			return "{container}"
		}
		return "{name}"
	case "COL-NAMESPACE":
		return "{namespace}"
	}
	return ""
}

// mapK9sArg replaces k9s's variables in arg with placeholders. missing are
// the ones KubeGlass has no placeholder for; kept are left for the shell
// ($KUBECONFIG).
func mapK9sArg(arg string, containers bool) (out string, missing, kept []string) {
	out = k9sVar.ReplaceAllStringFunc(arg, func(m string) string {
		sub := k9sVar.FindStringSubmatch(m)
		name := sub[2]
		if sub[1] != "" || strings.HasPrefix(m, "${") {
			name = sub[1]
		}
		switch {
		case name == "KUBECONFIG":
			kept = appendNew(kept, m)
			return m
		case strings.HasPrefix(name, "INPUT_"), strings.HasPrefix(name, "!"), k9sNames[name], strings.HasPrefix(name, "COL-"):
			if p := k9sPlaceholder(name, containers); p != "" {
				return p
			}
			missing = appendNew(missing, m)
			return m
		case sub[1] != "" && k9sNames[leadingName(name)]:
			// ${RESOURCE_GROUP:+...} and the like: shell syntax around a k9s variable.
			missing = appendNew(missing, m)
			return m
		}
		return m
	})
	return out, missing, kept
}

func leadingName(s string) string {
	end := strings.IndexFunc(s, func(r rune) bool {
		return (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_'
	})
	if end < 0 {
		return s
	}
	return s[:end]
}

func appendNew(list []string, s string) []string {
	if slices.Contains(list, s) {
		return list
	}
	return append(list, s)
}

// shellWords joins words into a command a POSIX shell splits back into
// them. A word that needs quoting is single-quoted; its placeholders stay
// placeholders, which the browser fills in quoted for where they are.
func shellWords(words []string) string {
	out := make([]string, len(words))
	for i, w := range words {
		out[i] = shellQuote(w)
	}
	return strings.Join(out, " ")
}

var plainWord = regexp.MustCompile(`^[A-Za-z0-9@%+=:,./_{}-]+$`)

func shellQuote(w string) string {
	if plainWord.MatchString(w) {
		return w
	}
	return "'" + strings.ReplaceAll(w, "'", `'\''`) + "'"
}

func (imp *K9sImport) plugins(data []byte, have existingIndex) error {
	var file struct {
		Plugins map[string]k9sPlugin `json:"plugins"`
	}
	if err := yaml.Unmarshal(data, &file); err != nil {
		return fmt.Errorf("reading it as YAML: %w", err)
	}
	for _, name := range slices.Sorted(maps.Keys(file.Plugins)) {
		imp.plugin(name, file.Plugins[name], have)
	}
	return nil
}

func (imp *K9sImport) plugin(name string, p k9sPlugin, have existingIndex) {
	e := K9sEntry{Source: k9sPlugins, Name: name, Status: K9sMaps}
	skip := func(format string, args ...any) {
		e.Status = K9sSkipped
		e.Notes = append(e.Notes, fmt.Sprintf(format, args...))
		imp.Entries = append(imp.Entries, e)
	}
	note := func(format string, args ...any) {
		e.Status = K9sChanged
		e.Notes = append(e.Notes, fmt.Sprintf(format, args...))
	}
	if strings.TrimSpace(p.Command) == "" {
		skip("it has no command")
		return
	}
	if len(p.Inputs) > 0 {
		skip("it asks for inputs ($INPUT_…), which KubeGlass can't ask for")
		return
	}
	if len(p.Pipes) > 0 {
		skip("it pipes its output into other commands, which KubeGlass doesn't do")
		return
	}

	// The kinds it is for. The containers view is a pod's containers.
	containers := slices.Contains(p.Scopes, "containers") || slices.Contains(p.Scopes, "co")
	var kinds, dropped []string
	for _, s := range p.Scopes {
		scope := strings.ToLower(strings.TrimSpace(s))
		switch {
		case scope == "all" || scope == "*":
			kinds = appendNew(kinds, "*")
		case scope == "containers" || scope == "co":
			if len(p.Scopes) == 1 {
				kinds = appendNew(kinds, "pods")
			} else {
				dropped = append(dropped, s)
			}
		case k9sViews[scope]:
			dropped = append(dropped, s)
		case k9sScopeKinds[scope] != "":
			kinds = appendNew(kinds, k9sScopeKinds[scope])
		case scope != "":
			kinds = appendNew(kinds, scope)
		}
	}
	if len(p.Scopes) > 1 {
		containers = false
	}
	if len(kinds) == 0 {
		if len(dropped) > 0 {
			skip("%s isn't a kind; KubeGlass puts actions on objects", strings.Join(dropped, ", "))
		} else {
			skip("it has no scopes")
		}
		return
	}
	if len(dropped) > 0 {
		note("left out the views %s, which aren't kinds", strings.Join(dropped, ", "))
	}

	words := []string{strings.TrimSpace(p.Command)}
	for _, a := range p.Args {
		words = append(words, fmt.Sprint(a))
	}
	var missing, kept []string
	for i, w := range words {
		out, m, k := mapK9sArg(w, containers)
		words[i] = out
		for _, s := range m {
			missing = appendNew(missing, s)
		}
		for _, s := range k {
			kept = appendNew(kept, s)
		}
	}
	if len(missing) > 0 {
		skip("KubeGlass has no placeholder for %s", strings.Join(missing, ", "))
		return
	}
	action := Action{Name: strings.TrimSpace(p.Description), Kinds: kinds, Command: shellWords(words)}
	if action.Name == "" {
		action.Name = name
	}
	if have.actions[action.Name+"\x00"+action.Command] {
		e.Status = K9sExists
		e.Notes = append(e.Notes, "the extensions file has this action already")
		imp.Entries = append(imp.Entries, e)
		return
	}
	if containers {
		note("runs on pods; {container} is the container you pick when it runs")
	}
	if len(kept) > 0 {
		note("%s stays as it is, for the shell to fill in", strings.Join(kept, ", "))
	}
	if p.ShortCut != "" {
		key, err := NormalizeKey(p.ShortCut)
		switch {
		case err != nil:
			note("left out the key: %v", err)
		default:
			if taken := keyTaken(have, kinds, key); taken != "" {
				note("left out the key %s, which %q has on the same kind", key, taken)
			} else {
				action.Key = key
				have.keys[key] = append(have.keys[key], action)
			}
		}
	}
	if p.Background {
		note("runs in a terminal tab, where you see its output (k9s ran it in the background)")
	}
	if p.Dangerous {
		note("k9s hid it on read-only clusters; KubeGlass shows the command and asks before it runs")
	}
	if p.Override {
		note("KubeGlass's own keys come first; Settings › Extensions says when one is taken")
	}
	have.actions[action.Name+"\x00"+action.Command] = true
	imp.Add.Actions = append(imp.Add.Actions, action)
	e.Result = resultYAML("actions", actionNode(action), "")
	imp.Entries = append(imp.Entries, e)
}

// keyTaken is the action that has key on one of kinds already ("*" is
// on every kind).
func keyTaken(have existingIndex, kinds []string, key string) string {
	for _, a := range have.keys[key] {
		for _, k := range kinds {
			if k == "*" || slices.ContainsFunc(a.Kinds, func(other string) bool { return other == "*" || strings.EqualFold(other, k) }) {
				return a.Name
			}
		}
	}
	return ""
}

// k9sHotkey is an entry of k9s's hotkeys.yaml.
type k9sHotkey struct {
	ShortCut    string `json:"shortCut"`
	Description string `json:"description"`
	Command     string `json:"command"`
	KeepHistory bool   `json:"keepHistory"`
	Override    bool   `json:"override"`
}

func (imp *K9sImport) hotkeys(data []byte, have existingIndex) error {
	var file struct {
		HotKeys map[string]k9sHotkey `json:"hotKeys"`
	}
	if err := yaml.Unmarshal(data, &file); err != nil {
		return fmt.Errorf("reading it as YAML: %w", err)
	}
	for _, name := range slices.Sorted(maps.Keys(file.HotKeys)) {
		h := file.HotKeys[name]
		e := K9sEntry{Source: k9sHotkeys, Name: name, Status: K9sMaps}
		command := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(h.Command), ":"))
		short := h.ShortCut
		if short == "" {
			short = name
		}
		key, err := NormalizeKey(short)
		word, rest, _ := strings.Cut(command, " ")
		view := strings.ToLower(word)
		switch {
		case command == "":
			e.Status, e.Notes = K9sSkipped, []string{"it has no command"}
		case strings.Contains(command, "$"):
			e.Status, e.Notes = K9sSkipped, []string{"its command uses variables, and KubeGlass's hotkeys run a fixed command"}
		case err != nil:
			e.Status, e.Notes = K9sSkipped, []string{err.Error()}
		case k9sViews[view] && k9sPaletteViews[view] == "":
			e.Status, e.Notes = K9sSkipped, []string{fmt.Sprintf("%s is a k9s view that KubeGlass's palette doesn't have", word)}
		case have.hotkeys[key]:
			e.Status, e.Notes = K9sExists, []string{fmt.Sprintf("the extensions file has a hotkey %s already", key)}
		default:
			if to := k9sPaletteViews[view]; to != "" {
				if to != view {
					e.Status = K9sChanged
					e.Notes = append(e.Notes, fmt.Sprintf("k9s's :%s is :%s in KubeGlass's palette", word, to))
				}
				// Only :ctx takes something after it (a context's name).
				if rest = strings.TrimSpace(rest); rest != "" && !paletteTakesName[to] {
					e.Status = K9sChanged
					e.Notes = append(e.Notes, fmt.Sprintf("KubeGlass's :%s takes nothing after it, so %q is left out", to, rest))
					rest = ""
				}
				command = strings.TrimSpace(to + " " + rest)
			}
			// dp and the like are k9s's own names; KubeGlass knows the kind's.
			// Singular and plural names and Kubernetes' short names are the palette's too.
			if kind := k9sScopeKinds[view]; kind != "" && !paletteWords[view] {
				e.Status = K9sChanged
				e.Notes = append(e.Notes, fmt.Sprintf("%s is k9s's name for %s, which KubeGlass uses", word, kind))
				command = strings.TrimSpace(kind + " " + rest)
			}
			hk := Hotkey{Command: ":" + command, Description: strings.TrimSpace(h.Description)}
			if imp.Add.Hotkeys == nil {
				imp.Add.Hotkeys = map[string]Hotkey{}
			}
			imp.Add.Hotkeys[key] = hk
			have.hotkeys[key] = true
			e.Result = resultYAML("hotkeys", hotkeyNode(hk), key)
			if h.Override {
				e.Status = K9sChanged
				e.Notes = append(e.Notes, "KubeGlass's own keys come first; Settings › Extensions says when one is taken")
			}
		}
		imp.Entries = append(imp.Entries, e)
	}
	return nil
}

func (imp *K9sImport) aliases(data []byte, have existingIndex) error {
	var file struct {
		Aliases map[string]string `json:"aliases"`
	}
	if err := yaml.Unmarshal(data, &file); err != nil {
		return fmt.Errorf("reading it as YAML: %w", err)
	}
	for _, name := range slices.Sorted(maps.Keys(file.Aliases)) {
		e := K9sEntry{Source: k9sAliases, Name: name, Status: K9sMaps}
		target, why := aliasTarget(file.Aliases[name])
		switch {
		case strings.ContainsAny(name, " :") || name == "":
			e.Status, e.Notes = K9sSkipped, []string{"an alias can't have spaces or colons"}
		case why != "":
			e.Status, e.Notes = K9sSkipped, []string{why}
		case have.aliases[name]:
			e.Status, e.Notes = K9sExists, []string{"the extensions file has this alias already"}
		default:
			if imp.Add.Aliases == nil {
				imp.Add.Aliases = map[string]string{}
			}
			imp.Add.Aliases[name] = target
			have.aliases[name] = true
			e.Result = resultYAML("aliases", scalar(target), name)
		}
		imp.Entries = append(imp.Entries, e)
	}
	return nil
}

// aliasTarget writes a k9s alias's target (v1/pods, apps/v1/deployments,
// dp) as a kind KubeGlass resolves (pods, deployments.apps, deployments),
// or says why it can't.
func aliasTarget(gvr string) (string, string) {
	t := strings.TrimSpace(gvr)
	if strings.ContainsAny(t, " \t") {
		return "", "it opens a view with a namespace or labels too; KubeGlass's aliases name a kind"
	}
	parts := strings.Split(t, "/")
	switch len(parts) {
	case 1:
		if k := k9sScopeKinds[strings.ToLower(t)]; k != "" {
			return k, ""
		}
		if k9sViews[strings.ToLower(t)] {
			return "", t + " is a k9s view, not a kind"
		}
		return t, ""
	case 2:
		// version/resource: the core group.
		return parts[1], ""
	case 3:
		return parts[2] + "." + parts[0], ""
	}
	return "", fmt.Sprintf("%q isn't group/version/resource", t)
}
