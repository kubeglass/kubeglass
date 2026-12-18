// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package extensions reads the file that adds to KubeGlass's UI without a
// plugin runtime: actions on objects (a link to open, or a command to run
// or copy), extra list columns for any kind, names and keys for the
// palette's ":", links in the sidebar, and cards on objects' pages.
//
// The file is YAML:
//
//	actions:
//	  - name: Grafana
//	    kinds: [Deployment, StatefulSet]
//	    url: https://grafana.example.com/d/abc?var-ns={namespace}&var-app={name}
//	  - name: Tail with stern
//	    kinds: [Deployment]
//	    command: stern -n {namespace} {name} --context {context}
//	    key: Shift-T
//	columns:
//	  - kind: Certificate.cert-manager.io
//	    name: Issuer
//	    path: .spec.issuerRef.name
//	aliases:
//	  cert: certificates.cert-manager.io
//	hotkeys:
//	  Shift-1: ":dp"
//	links:
//	  - label: Argo CD
//	    url: https://argocd.example.com/applications
//	    icon: git
//	panels:
//	  - name: CPU
//	    kinds: [Deployment]
//	    iframe: https://grafana.example.com/d-solo/abc/app?var-app={name}&panelId=2
//	allowedOrigins:
//	  - https://grafana.example.com
//
// Every entry can have when: (contexts, namespaces, kinds, labels) to show
// only where it applies. The browser fills in the placeholders. The server
// never runs a command: the UI runs it in a terminal tab when KubeGlass has
// a local shell, and copies it otherwise.
package extensions

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/labels"
	"sigs.k8s.io/yaml"
)

// Action is something to do with an object: open URL, or run Command.
type Action struct {
	Name string `json:"name"`
	// Kinds are kind names (Deployment), or plural.group for custom
	// resources (certificates.cert-manager.io); "*" is every kind.
	Kinds   Strings `json:"kinds"`
	URL     string  `json:"url,omitempty"`
	Command string  `json:"command,omitempty"`
	// Key runs the action on the row a list's keyboard is on, or on the
	// object of the page: Shift-L, Ctrl-J. Served normalized (NormalizeKey).
	Key  string `json:"key,omitempty"`
	When *When  `json:"when,omitempty"`
}

// Column is an extra column in one kind's list: the value at Path.
type Column struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	// Path is a field of the object, as .spec.issuerRef.name,
	// .status.conditions[type=Ready].status or .spec.containers[0].image.
	Path string `json:"path"`
	When *When  `json:"when,omitempty"`
}

// Hotkey runs a command of the palette's ":" (":dp", ":po kube-system"),
// as k9s's hotkeys do. In the file it is the command alone, or an object
// with a description and when.
type Hotkey struct {
	Command     string `json:"command"`
	Description string `json:"description,omitempty"`
	When        *When  `json:"when,omitempty"`
}

// UnmarshalJSON reads "Shift-1: :dp" as well as the object form, strictly.
func (h *Hotkey) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		*h = Hotkey{Command: s}
		return nil
	}
	type plain Hotkey
	var p plain
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&p); err != nil {
		return err
	}
	*h = Hotkey(p)
	return nil
}

// Link is an entry in the sidebar that opens URL in a new tab.
type Link struct {
	Label string `json:"label"`
	// URL may hold {context} and {namespace} (the namespace picked, empty
	// for all of them).
	URL string `json:"url"`
	// Icon is one of LinkIcons; "link" when empty.
	Icon string `json:"icon,omitempty"`
	When *When  `json:"when,omitempty"`
}

// LinkIcons are the icons a link can have. web/src/lib/extensions.ts draws them.
var LinkIcons = []string{"link", "dashboard", "chart", "logs", "git", "book", "bug", "bell", "cloud", "database", "shield", "terminal", "globe", "rocket", "gauge", "box"}

// Panel is a card on the pages of objects of Kinds: a page of another
// site in a sandboxed iframe (IFrame, whose origin must be in the file's
// allowedOrigins), or a table of the object's Fields.
type Panel struct {
	Name   string  `json:"name"`
	Kinds  Strings `json:"kinds"`
	IFrame string  `json:"iframe,omitempty"`
	// Height of the iframe in CSS pixels; 0 is DefaultPanelHeight.
	Height int     `json:"height,omitempty"`
	Fields []Field `json:"fields,omitempty"`
	When   *When   `json:"when,omitempty"`
}

// Field is one row of a panel's table: the value at Path, as in Column.
type Field struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// Panel heights, in CSS pixels.
const (
	DefaultPanelHeight = 300
	minPanelHeight     = 100
	maxPanelHeight     = 2000
)

// When narrows where an entry applies. Each list matches when any of its
// items does, and every list given must match. Contexts and namespaces
// are names or globs (* is any text, ? one character); kinds are written
// as in Action.Kinds; labels is a label selector, as kubectl's -l, for
// entries about one object (actions, columns and panels).
type When struct {
	Contexts   Strings `json:"contexts,omitempty"`
	Namespaces Strings `json:"namespaces,omitempty"`
	Kinds      Strings `json:"kinds,omitempty"`
	Labels     string  `json:"labels,omitempty"`
}

// Strings is a list that the file may also give as one string.
type Strings []string

// UnmarshalJSON reads a string as a list of one.
func (s *Strings) UnmarshalJSON(b []byte) error {
	var one string
	if err := json.Unmarshal(b, &one); err == nil {
		*s = Strings{one}
		return nil
	}
	var list []string
	if err := json.Unmarshal(b, &list); err != nil {
		return err
	}
	*s = list
	return nil
}

// File is what the extensions file holds.
type File struct {
	Actions []Action          `json:"actions,omitempty"`
	Columns []Column          `json:"columns,omitempty"`
	Aliases map[string]string `json:"aliases,omitempty"`
	// Hotkeys are by key, normalized (NormalizeKey).
	Hotkeys map[string]Hotkey `json:"hotkeys,omitempty"`
	Links   []Link            `json:"links,omitempty"`
	Panels  []Panel           `json:"panels,omitempty"`
	// AllowedOrigins are the sites panels may frame, normalized
	// (scheme://host[:port]). The UI's Content-Security-Policy allows
	// exactly these as frame-src.
	AllowedOrigins []string `json:"allowedOrigins,omitempty"`
}

// Problem is a mistake in the file, with the line it is on when known.
type Problem struct {
	Text string `json:"text"`
	Line int    `json:"line,omitempty"`
}

// Loaded is the file as GET /api/v1/extensions serves it: what was read,
// from where, and what was wrong with it. Entries with mistakes are left
// out and named in Problems; the rest still work.
type Loaded struct {
	Path     string    `json:"path"`
	Found    bool      `json:"found"`
	Problems []Problem `json:"problems,omitempty"`
	File
}

// MaxSize is the largest file KubeGlass reads or writes, in bytes. It
// keeps a mistaken path (a log file) from being read whole.
const MaxSize = 1 << 20

// Parse reads an extensions file and drops the entries with mistakes,
// saying why and on which line.
func Parse(data []byte) (File, []Problem) {
	ix, err := newLineIndex(data)
	if err != nil {
		p := syntaxProblem(err)
		if line := brokenLine(data); line > p.Line {
			p.Line = line
		}
		return File{}, []Problem{p}
	}
	var f File
	if err := yaml.UnmarshalStrict(data, &f); err != nil {
		return File{}, []Problem{ix.decodeProblem(err)}
	}
	p := &problems{ix: ix}
	f.AllowedOrigins = p.origins(f.AllowedOrigins)
	f.Actions = p.actions(f.Actions)
	f.Columns = p.columns(f.Columns)
	f.Aliases = p.aliases(f.Aliases)
	f.Hotkeys = p.hotkeys(f.Hotkeys)
	f.Links = p.links(f.Links)
	f.Panels = p.panels(f.Panels, f.AllowedOrigins)
	return f, p.list
}

// problems collects the mistakes Parse finds, each with its line.
type problems struct {
	ix   lineIndex
	list []Problem
}

func (p *problems) add(line int, format string, args ...any) {
	p.list = append(p.list, Problem{Text: fmt.Sprintf(format, args...), Line: line})
}

func httpURL(u string) bool {
	return strings.HasPrefix(u, "https://") || strings.HasPrefix(u, "http://")
}

func (p *problems) actions(in []Action) []Action {
	var out []Action
	for i, a := range in {
		where := fmt.Sprintf("actions[%d]", i)
		if a.Name != "" {
			where = fmt.Sprintf("action %q", a.Name)
		}
		line := p.ix.at("actions", i)
		switch {
		case strings.TrimSpace(a.Name) == "":
			p.add(line, "%s: needs a name", where)
		case len(a.Kinds) == 0:
			p.add(line, "%s: needs kinds, or [\"*\"] for every kind", where)
		case (a.URL == "") == (a.Command == ""):
			p.add(line, "%s: needs either url or command", where)
		case a.URL != "" && !httpURL(a.URL):
			p.add(p.ix.at("actions", i, "url"), "%s: url must start with https:// or http://", where)
		default:
			if a.Key != "" {
				key, err := NormalizeKey(a.Key)
				if err != nil {
					p.add(p.ix.at("actions", i, "key"), "%s: %v", where, err)
					continue
				}
				a.Key = key
			}
			if p.when(a.When, where, true, "actions", i) {
				out = append(out, a)
			}
		}
	}
	return out
}

func (p *problems) columns(in []Column) []Column {
	var out []Column
	for i, c := range in {
		where := fmt.Sprintf("columns[%d]", i)
		switch {
		case c.Kind == "" || c.Name == "":
			p.add(p.ix.at("columns", i), "%s: needs kind and name", where)
		case !strings.HasPrefix(c.Path, "."):
			p.add(p.ix.at("columns", i, "path"), "%s: path must start with a dot, as .spec.replicas", where)
		case p.when(c.When, where, true, "columns", i):
			out = append(out, c)
		}
	}
	return out
}

func (p *problems) aliases(in map[string]string) map[string]string {
	out := map[string]string{}
	for _, alias := range slices.Sorted(maps.Keys(in)) {
		target := in[alias]
		if strings.TrimSpace(alias) == "" || strings.TrimSpace(target) == "" || strings.ContainsAny(alias, " :") {
			p.add(p.ix.at("aliases", alias), "alias %q: needs a name without spaces or colons, and a kind", alias)
			continue
		}
		// One kind, as the palette looks it up; a namespace is typed after the alias.
		if kind := strings.TrimSpace(target); strings.ContainsAny(kind, " \t") {
			p.add(p.ix.at("aliases", alias), "alias %q: %q isn't one kind; name only the kind, and type the namespace after the alias (:%s %s)",
				alias, kind, alias, strings.Fields(kind)[len(strings.Fields(kind))-1])
			continue
		}
		out[alias] = target
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (p *problems) hotkeys(in map[string]Hotkey) map[string]Hotkey {
	out := map[string]Hotkey{}
	from := map[string]string{}
	for _, written := range slices.Sorted(maps.Keys(in)) {
		h := in[written]
		where := fmt.Sprintf("hotkey %q", written)
		line := p.ix.at("hotkeys", written)
		key, err := NormalizeKey(written)
		if err != nil {
			p.add(line, "%s: %v", where, err)
			continue
		}
		if first, ok := from[key]; ok {
			p.add(line, "%s: the same key as %q", where, first)
			continue
		}
		h.Command = strings.TrimSpace(h.Command)
		if !strings.HasPrefix(h.Command, ":") {
			h.Command = ":" + h.Command
		}
		if strings.TrimSpace(h.Command[1:]) == "" {
			p.add(line, "%s: needs a command of the palette's \":\", as :dp", where)
			continue
		}
		if !p.when(h.When, where, false, "hotkeys", written) {
			continue
		}
		from[key] = written
		out[key] = h
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (p *problems) links(in []Link) []Link {
	var out []Link
	for i, l := range in {
		where := fmt.Sprintf("links[%d]", i)
		if l.Label != "" {
			where = fmt.Sprintf("link %q", l.Label)
		}
		switch {
		case strings.TrimSpace(l.Label) == "":
			p.add(p.ix.at("links", i), "%s: needs a label", where)
		case !httpURL(l.URL):
			p.add(p.ix.at("links", i, "url"), "%s: url must start with https:// or http://", where)
		case l.Icon != "" && !slices.Contains(LinkIcons, l.Icon):
			p.add(p.ix.at("links", i, "icon"), "%s: icon must be one of %s", where, strings.Join(LinkIcons, ", "))
		case p.when(l.When, where, false, "links", i):
			out = append(out, l)
		}
	}
	return out
}

func (p *problems) panels(in []Panel, allowed []string) []Panel {
	var out []Panel
	for i, pn := range in {
		where := fmt.Sprintf("panels[%d]", i)
		if pn.Name != "" {
			where = fmt.Sprintf("panel %q", pn.Name)
		}
		line := p.ix.at("panels", i)
		switch {
		case strings.TrimSpace(pn.Name) == "":
			p.add(line, "%s: needs a name", where)
			continue
		case len(pn.Kinds) == 0:
			p.add(line, "%s: needs kinds, or [\"*\"] for every kind", where)
			continue
		case (pn.IFrame == "") == (len(pn.Fields) == 0):
			p.add(line, "%s: needs either iframe or fields", where)
			continue
		case pn.Height != 0 && (pn.Height < minPanelHeight || pn.Height > maxPanelHeight):
			p.add(p.ix.at("panels", i, "height"), "%s: height must be between %d and %d", where, minPanelHeight, maxPanelHeight)
			continue
		}
		if pn.IFrame != "" {
			origin, err := templateOrigin(pn.IFrame)
			if err != nil {
				p.add(p.ix.at("panels", i, "iframe"), "%s: iframe %v", where, err)
				continue
			}
			if !slices.Contains(allowed, origin) {
				p.add(p.ix.at("panels", i, "iframe"), "%s: %s isn't in allowedOrigins", where, origin)
				continue
			}
		}
		ok := true
		for j, fd := range pn.Fields {
			if fd.Name == "" || !strings.HasPrefix(fd.Path, ".") {
				p.add(p.ix.at("panels", i, "fields", j), "%s: fields[%d] needs a name and a path that starts with a dot", where, j)
				ok = false
			}
		}
		if ok && p.when(pn.When, where, true, "panels", i) {
			out = append(out, pn)
		}
	}
	return out
}

// origins keeps the allowed origins that are an origin and nothing more,
// normalized and without repeats.
func (p *problems) origins(in []string) []string {
	var out []string
	for i, o := range in {
		origin, err := NormalizeOrigin(o)
		if err != nil {
			p.add(p.ix.at("allowedOrigins", i), "allowedOrigins[%d]: %v", i, err)
			continue
		}
		if !slices.Contains(out, origin) {
			out = append(out, origin)
		}
	}
	return out
}

// when checks an entry's when:, and reports whether the entry may stay.
// aboutObject is false for links and hotkeys, which have no object for
// labels to match.
func (p *problems) when(w *When, where string, aboutObject bool, path ...any) bool {
	if w == nil {
		return true
	}
	line := p.ix.at(append(path, "when")...)
	for _, field := range []struct {
		name string
		list Strings
	}{{"contexts", w.Contexts}, {"namespaces", w.Namespaces}, {"kinds", w.Kinds}} {
		if slices.ContainsFunc(field.list, func(s string) bool { return strings.TrimSpace(s) == "" }) {
			p.add(line, "%s: when.%s has an empty item", where, field.name)
			return false
		}
	}
	if w.Labels == "" {
		return true
	}
	if !aboutObject {
		p.add(line, "%s: when.labels needs an object, and this entry isn't about one", where)
		return false
	}
	if _, err := labels.Parse(w.Labels); err != nil {
		p.add(line, "%s: when.labels isn't a label selector: %v", where, err)
		return false
	}
	return true
}

var (
	// hostName is a DNS name or an IPv4 address, lowercase.
	hostName = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)
	// lineInError finds the line in yaml's error messages.
	lineInError = regexp.MustCompile(`^yaml: line (\d+): (.*)$`)
)

// NormalizeOrigin returns an origin as browsers write it
// (scheme://host[:port], lowercase, without the scheme's own port), or
// why it isn't one. Only http and https origins with a host name or IPv4
// address pass, so the result is safe to put in a Content-Security-Policy.
func NormalizeOrigin(s string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(s))
	switch {
	case err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "":
		return "", fmt.Errorf("%q must be an origin, as https://grafana.example.com", s)
	case u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.Opaque != "":
		return "", fmt.Errorf("%q must be only scheme, host and port, as https://grafana.example.com", s)
	}
	host := strings.ToLower(u.Hostname())
	if !hostName.MatchString(host) {
		return "", fmt.Errorf("%q needs a host name or IPv4 address, without wildcards", s)
	}
	port := u.Port()
	if port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("%q has a port that isn't one", s)
		}
		if (u.Scheme == "https" && n == 443) || (u.Scheme == "http" && n == 80) {
			port = ""
		} else {
			port = strconv.Itoa(n)
		}
	}
	origin := u.Scheme + "://" + host
	if port != "" {
		origin += ":" + port
	}
	return origin, nil
}

// templateOrigin is the origin of an address template, which must not have
// placeholders before the path.
func templateOrigin(tmpl string) (string, error) {
	scheme, rest, ok := strings.Cut(tmpl, "://")
	if !ok || (scheme != "https" && scheme != "http") {
		return "", errors.New("must start with https:// or http://")
	}
	end := strings.IndexAny(rest, "/?#")
	if end < 0 {
		end = len(rest)
	}
	if strings.ContainsAny(rest[:end], "{}") {
		return "", errors.New("can't have placeholders in its host")
	}
	return NormalizeOrigin(scheme + "://" + rest[:end])
}

// syntaxProblem is a YAML error as a problem on its line.
func syntaxProblem(err error) Problem {
	msg := err.Error()
	if m := lineInError.FindStringSubmatch(msg); m != nil {
		line, _ := strconv.Atoi(m[1])
		return Problem{Text: m[2], Line: line}
	}
	return Problem{Text: strings.TrimPrefix(msg, "yaml: ")}
}

var (
	unknownField = regexp.MustCompile(`unknown field "([^"]+)"`)
	wrongType    = regexp.MustCompile(`cannot unmarshal (\w+) into Go struct field \w*\.([\w.-]+) of type (\S+)`)
)

// decodeProblem says what UnmarshalStrict refused, plainly and on the
// line of the key when it can find it.
func (ix lineIndex) decodeProblem(err error) Problem {
	msg := err.Error()
	if m := unknownField.FindStringSubmatch(msg); m != nil {
		return Problem{Text: fmt.Sprintf("unknown key %q", m[1]), Line: ix.key(m[1])}
	}
	if m := wrongType.FindStringSubmatch(msg); m != nil {
		// actions.0.command: the path through the file, positions as numbers.
		var path []any
		var written strings.Builder
		for part := range strings.SplitSeq(m[2], ".") {
			if n, err := strconv.Atoi(part); err == nil {
				path = append(path, n)
				fmt.Fprintf(&written, "[%d]", n)
				continue
			}
			path = append(path, part)
			if written.Len() > 0 {
				written.WriteByte('.')
			}
			written.WriteString(part)
		}
		want := map[string]string{"string": "text", "[]string": "a list", "int": "a number", "bool": "true or false", "extensions.Strings": "text or a list"}[m[3]]
		if want == "" {
			want = m[3]
		}
		return Problem{Text: fmt.Sprintf("%s must be %s, not %s", written.String(), want, m[1]), Line: ix.at(path...)}
	}
	for _, prefix := range []string{"error unmarshaling JSON: ", "while decoding JSON: ", "json: ", "error converting YAML to JSON: "} {
		msg = strings.TrimPrefix(msg, prefix)
	}
	if p := syntaxProblem(errors.New(msg)); p.Line > 0 {
		return p
	}
	return Problem{Text: msg}
}
