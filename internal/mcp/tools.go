// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/google/jsonschema-go/jsonschema"
	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// tool maps one MCP tool onto one KubeGlass endpoint.
type tool struct {
	name        string
	description string
	method      string
	// paths are tried in order; the first whose {placeholders} all have
	// arguments is used. List the most specific first.
	paths  []string
	params []param
	// body builds a POST or PUT body from the arguments. Nil sends the
	// arguments that are not in the path, as they are.
	body func(args map[string]any) any
	// resolve fills in arguments the path needs from the ones given, before
	// the call (list_resources looks up a kind's group and version). It
	// reports its own requests through resolvePaths.
	resolve      func(ctx context.Context, c *Client, args map[string]any) error
	resolvePaths []string
	// convert changes KubeGlass's answer before the model gets it: it
	// makes lists compact and hides Secret values in Helm manifests. It
	// gets the arguments the request was made with. Its tool reads
	// answers of up to maxRead; the others, up to maxResponse. Nil passes
	// the answer on as it is.
	convert func(args map[string]any, data []byte) ([]byte, error)
	// explain words an error KubeGlass answered with for the model, where
	// KubeGlass's own words are for someone calling its API, or gives ""
	// to pass it on as it is.
	explain func(args map[string]any, err *apiError) string
	// whole keeps the answer as it is, for one that says beside its data
	// what it couldn't read; others are unwrapped to their data.
	whole bool
	// allClusters is a tool that answers about every cluster, so it takes
	// no cluster argument; the others do (clusterParam).
	allClusters bool
	// fixed is the query sent with every call, over any argument of the
	// same name: a preview's dryRun=true.
	fixed url.Values
	// answers are the error codes whose response carries an answer in its
	// data, passed on as the tool's answer: a dry run in which every object
	// would fail answers 422 with each object's result.
	answers []string
}

// param is one tool argument. Arguments not used in the path go to the
// query string (GET) or the body (POST, PUT) under the same name;
// arguments a tool doesn't declare are dropped.
type param struct {
	name        string
	kind        string // "string", "integer" or "boolean"
	description string
	required    bool
	enum        []string
	// local is an argument the tool's convert reads, not sent to KubeGlass.
	local bool
	// narrows is how narrower names it, for an argument that asks for less.
	narrows string
	// def is sent when the model gives no value, for an argument whose
	// default here is smaller than the API's.
	def any
}

func str(name, desc string) param { return param{name: name, kind: "string", description: desc} }

func num(name, desc string) param { return param{name: name, kind: "integer", description: desc} }

func flag(name, desc string) param     { return param{name: name, kind: "boolean", description: desc} }
func required(p param) param           { p.required = true; return p }
func oneOf(p param, v ...string) param { p.enum = v; return p }

// orDefault is p sent as def when the model leaves it out.
func orDefault(p param, def any) param { p.def = def; return p }

// filter is an argument convert narrows the answer by; narrows says how
// narrower names it.
func filter(p param, narrows string) param { p.local, p.narrows = true, narrows; return p }

// clusterParam is the cluster a tool asks about. Without it, a call asks
// about the cluster KubeGlass opened on, whatever the UI shows now.
var clusterParam = param{
	name: "cluster", kind: "string", local: true,
	description: "Kubeconfig context to ask, as list_clusters names them. Leave empty for the cluster KubeGlass opened on.",
}

// arguments are the tool's params and, unless it answers about every
// cluster, clusterParam.
func (t tool) arguments() []param {
	if t.allClusters {
		return t.params
	}
	return append(t.params[:len(t.params):len(t.params)], clusterParam)
}

var (
	namespace    = str("namespace", "Namespace. Leave empty for all namespaces.")
	namespaceReq = required(str("namespace", "Namespace."))
	nameReq      = required(str("name", "Name."))
)

// Paths returns the method and paths of every tool, for tests that check
// them against the server's routes.
func Paths() map[string][]string {
	out := make(map[string][]string, len(tools))
	for _, t := range tools {
		for _, p := range t.resolvePaths {
			out[t.name] = append(out[t.name], http.MethodGet+" "+p)
		}
		for _, p := range t.paths {
			out[t.name] = append(out[t.name], t.method+" "+p)
		}
	}
	return out
}

var placeholder = regexp.MustCompile(`\{(\w+)\}`)

func (t tool) sdkTool() *sdk.Tool {
	schema := &jsonschema.Schema{Type: "object", Properties: map[string]*jsonschema.Schema{}}
	for _, p := range t.arguments() {
		ps := &jsonschema.Schema{Type: p.kind, Description: p.description}
		for _, e := range p.enum {
			ps.Enum = append(ps.Enum, e)
		}
		schema.Properties[p.name] = ps
		if p.required {
			schema.Required = append(schema.Required, p.name)
		}
	}
	return &sdk.Tool{
		Name:        t.name,
		Description: t.description,
		InputSchema: schema,
		Annotations: &sdk.ToolAnnotations{ReadOnlyHint: true, OpenWorldHint: new(false)},
	}
}

func (t tool) handler(c *Client) sdk.ToolHandler {
	return func(ctx context.Context, req *sdk.CallToolRequest) (*sdk.CallToolResult, error) {
		given := map[string]any{}
		if len(req.Params.Arguments) > 0 {
			if err := json.Unmarshal(req.Params.Arguments, &given); err != nil {
				return errorResult("arguments must be a JSON object"), nil //nolint:nilerr // reported to the model as a tool error
			}
		}
		// Only the arguments the tool declares go on: an argument the
		// model was talked into adding, such as showValues, doesn't.
		args := map[string]any{}
		params := t.arguments()
		for _, p := range params {
			v, ok := given[p.name]
			if p.required && (!ok || v == "" || v == nil) {
				return errorResult(p.name + " is required"), nil
			}
			if ok {
				args[p.name] = v
			} else if p.def != nil {
				args[p.name] = p.def
			}
		}
		if name := argString(args["cluster"]); name != "" {
			ctx = onCluster(ctx, name)
		}
		if t.resolve != nil {
			if err := t.resolve(ctx, c, args); err != nil {
				return errorResult(err.Error()), nil
			}
		}
		path, rest, err := t.buildPath(args)
		if err != nil {
			return errorResult(err.Error()), nil
		}
		for _, p := range params {
			if p.local {
				delete(rest, p.name)
			}
		}
		var body any
		var values url.Values
		if t.method == http.MethodGet {
			values = queryValues(rest)
		} else {
			values = url.Values{}
			body = rest
			if t.body != nil {
				body = t.body(args)
			}
		}
		for k, v := range t.fixed {
			values[k] = v
		}
		if q := values.Encode(); q != "" {
			path += "?" + q
		}
		limit := maxResponse
		if t.convert != nil {
			limit = maxRead
		}
		data, err := c.doLimited(ctx, t.method, path, body, limit)
		var answered *apiError
		if errors.As(err, &answered) && slices.Contains(t.answers, answered.code) && answered.body != nil {
			data, err = answered.body, nil
		}
		if err == nil && t.convert != nil {
			data, err = t.convert(args, data)
		}
		if errors.As(err, &answered) && t.explain != nil {
			if msg := t.explain(args, answered); msg != "" {
				return errorResult(msg), nil
			}
		}
		var text string
		if err == nil {
			// A whole answer keeps what it says beside its data.
			if text = unwrapped(data); t.whole {
				text = compact(data)
			}
			if len(text) > maxResponse {
				err = &tooLargeError{limit: maxResponse}
			}
		}
		// Part of an answer would pass for all of it.
		var tooLarge *tooLargeError
		if errors.As(err, &tooLarge) {
			return errorResult(fmt.Sprintf("KubeGlass's answer is larger than %s, the most %s passes on, so none of it is sent. %s",
				sizeText(tooLarge.limit), t.name, t.narrower(args))), nil
		}
		if err != nil {
			return errorResult(err.Error()), nil
		}
		return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: text}}}, nil
	}
}

// narrower says how to ask the tool for less: the arguments it takes that
// narrow its answer, but a namespace already given.
func (t tool) narrower(args map[string]any) string {
	var ways []string
	for _, p := range t.params {
		switch p.name {
		case "namespace":
			if argString(args["namespace"]) == "" {
				ways = append(ways, "a namespace")
			}
		case "labelSelector":
			ways = append(ways, "a labelSelector (app=web)")
		case "tailLines", "limit":
			ways = append(ways, "a smaller "+p.name)
		case "yaml":
			ways = append(ways, "a manifest with fewer objects")
		default:
			if p.narrows != "" && argString(args[p.name]) == "" {
				ways = append(ways, p.narrows)
			}
		}
	}
	if len(ways) == 0 {
		return "Ask for less with another tool."
	}
	return "Ask for less: give " + strings.Join(ways, ", or ") + "."
}

// buildPath fills the first usable path template and returns the
// arguments it did not use.
func (t tool) buildPath(args map[string]any) (string, map[string]any, error) {
	for _, tmpl := range t.paths {
		used := map[string]bool{}
		missing := false
		path := placeholder.ReplaceAllStringFunc(tmpl, func(m string) string {
			name := m[1 : len(m)-1]
			v := argString(args[name])
			if v == "" {
				missing = true
				return m
			}
			used[name] = true
			return url.PathEscape(v)
		})
		if missing {
			continue
		}
		rest := map[string]any{}
		for k, v := range args {
			if !used[k] {
				rest[k] = v
			}
		}
		return path, rest, nil
	}
	return "", nil, fmt.Errorf("missing arguments for %s", t.name)
}

// queryValues are the arguments that have a value, as a query.
func queryValues(args map[string]any) url.Values {
	v := url.Values{}
	for k, a := range args {
		if s := argString(a); s != "" {
			v.Set(k, s)
		}
	}
	return v
}

func argString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(x)
	default:
		return fmt.Sprint(x)
	}
}

// unwrapped is KubeGlass's answer without its {"data": ...} envelope, as
// compact JSON (compact).
func unwrapped(data []byte) string {
	var env struct {
		Data json.RawMessage `json:"data"`
	}
	if json.Unmarshal(data, &env) == nil && len(env.Data) > 0 {
		data = env.Data
	}
	return compact(data)
}

// compact is JSON without the spaces and line breaks between its tokens,
// which a model doesn't need and pays for, or what isn't JSON as it is.
func compact(data []byte) string {
	var buf bytes.Buffer
	if json.Compact(&buf, data) != nil {
		return strings.TrimSpace(string(data))
	}
	return buf.String()
}

// helmRelease hides each value of the Secrets in a release's manifest,
// and in its hooks' (k8s.Redacted): KubeGlass answers with a hash of each
// value, one from before with the values themselves. A manifest too large
// to pass on gives way to the list of its objects, which get_resource
// reads.
func helmRelease(_ map[string]any, data []byte) ([]byte, error) {
	var env struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(data, &env); err != nil {
		return nil, fmt.Errorf("cannot read KubeGlass's answer: %w", err)
	}
	hooks, _ := env.Data["hooks"].([]any)
	for _, h := range hooks {
		if hook, ok := h.(map[string]any); ok {
			if m, ok := hook["manifest"].(string); ok {
				hook["manifest"] = redactManifest(m)
			}
		}
	}
	manifest, ok := env.Data["manifest"].(string)
	if !ok {
		return encodeJSON(env)
	}
	env.Data["manifest"] = redactManifest(manifest)
	out, err := encodeJSON(env)
	if err != nil || len(unwrapped(out)) <= maxResponse {
		return out, err
	}
	delete(env.Data, "manifest")
	env.Data["objects"] = manifestObjects(manifest)
	env.Data["manifestLeftOut"] = fmt.Sprintf("The manifest is %s, more than these tools pass on, so its objects are listed instead. get_resource reads one in full.", sizeText(len(manifest)))
	return encodeJSON(env)
}

// redactManifest is manifest with each value of its Secrets k8s.Redacted.
func redactManifest(manifest string) string {
	return k8s.MapManifestSecrets(manifest, func(secret map[string]any) bool {
		k8s.RedactSecret(secret)
		return true
	})
}

// alikeNamesShown is how many of a fold's names list_problems passes on.
const alikeNamesShown = 20

// fewAlikeNames keeps the first alikeNamesShown names of each fold in a
// list_problems answer, with moreNames saying how many more there are: a
// fold names up to 1,000 objects, about 48 KB for runner pods, and ten
// such folds went past what the tools pass on, so the tool answered an
// error instead of the problems. The rest of the answer is as it came.
func fewAlikeNames(_ map[string]any, data []byte) ([]byte, error) {
	var env map[string]json.RawMessage
	if err := json.Unmarshal(data, &env); err != nil {
		return nil, fmt.Errorf("cannot read KubeGlass's answer: %w", err)
	}
	var rows []json.RawMessage
	if err := json.Unmarshal(env["data"], &rows); err != nil {
		return data, nil //nolint:nilerr // not a list of rows: as it came
	}
	changed := false
	for i, row := range rows {
		var fields map[string]json.RawMessage
		if json.Unmarshal(row, &fields) != nil || fields["alike"] == nil {
			continue
		}
		var alike map[string]any
		if json.Unmarshal(fields["alike"], &alike) != nil {
			continue
		}
		names, _ := alike["names"].([]any)
		if len(names) <= alikeNamesShown {
			continue
		}
		alike["names"] = names[:alikeNamesShown]
		more := len(names) - alikeNamesShown
		// The row's count is all of them, past the names the API sends.
		if count, ok := fields["count"]; ok {
			var n int
			if json.Unmarshal(count, &n) == nil && n > len(names) {
				more = n - alikeNamesShown
			}
		}
		alike["moreNames"] = more
		short, err := encodeJSON(alike)
		if err != nil {
			return nil, err
		}
		// In place, so the row's fields keep their order.
		rows[i] = bytes.Replace(row, fields["alike"], bytes.TrimSpace(short), 1)
		changed = true
	}
	if !changed {
		return data, nil
	}
	short, err := encodeJSON(rows)
	if err != nil {
		return nil, err
	}
	env["data"] = bytes.TrimSpace(short)
	return encodeJSON(env)
}

// encodeJSON is v as JSON, with < and > as they are: notes and templates
// have them.
func encodeJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// sourceLine is the comment Helm puts above each template's document.
var sourceLine = regexp.MustCompile(`(?m)^# Source: (.+)$`)

// manifestObject is one object of a release's manifest.
type manifestObject struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace,omitempty"`
	// Source is the template it came from.
	Source string `json:"source,omitempty"`
}

// manifestObjects lists the objects of a release's manifest, split into
// documents and read as Kubernetes reads them.
func manifestObjects(manifest string) []manifestObject {
	out := []manifestObject{}
	for _, doc := range k8s.ManifestDocuments(manifest) {
		objs, err := k8s.DecodeManifestDocument(doc)
		if err != nil {
			continue
		}
		source := ""
		if m := sourceLine.FindStringSubmatch(doc); m != nil {
			source = strings.TrimSpace(m[1])
		}
		for _, obj := range objs {
			u, _ := obj.(map[string]any)
			kind, _ := u["kind"].(string)
			if kind == "" {
				continue
			}
			md, _ := u["metadata"].(map[string]any)
			name, _ := md["name"].(string)
			namespace, _ := md["namespace"].(string)
			out = append(out, manifestObject{Kind: kind, Name: name, Namespace: namespace, Source: source})
		}
	}
	return out
}

// compactObjects turns the objects route's answer (api.ObjectsResponse)
// into the objects' API group (empty for the core group), version and
// resource, which get_resource takes, and one entry per object: its name,
// its namespace and the status summary KubeGlass made of it.
// get_resource reads an object in full.
func compactObjects(args map[string]any, data []byte) ([]byte, error) {
	var resp struct {
		Data []struct {
			Metadata struct {
				Name      string `json:"name"`
				Namespace string `json:"namespace"`
				UID       string `json:"uid"`
			} `json:"metadata"`
		} `json:"data"`
		Summaries map[string]json.RawMessage `json:"summaries"`
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		return nil, fmt.Errorf("cannot read KubeGlass's answer: %w", err)
	}
	type entry struct {
		Name      string          `json:"name"`
		Namespace string          `json:"namespace,omitempty"`
		Status    json.RawMessage `json:"status,omitempty"`
	}
	objects := make([]entry, 0, len(resp.Data))
	for _, o := range resp.Data {
		// Keyed as the route keys them: by uid, or by namespace/name for an object without one (PodMetrics).
		key := o.Metadata.UID
		if key == "" {
			key = o.Metadata.Namespace + "/" + o.Metadata.Name
		}
		objects = append(objects, entry{Name: o.Metadata.Name, Namespace: o.Metadata.Namespace, Status: resp.Summaries[key]})
	}
	group := argString(args["group"])
	if group == "_core" {
		group = ""
	}
	return encodeJSON(map[string]any{"data": map[string]any{
		"group":    group,
		"version":  argString(args["version"]),
		"resource": argString(args["resource"]),
		"objects":  objects,
	}})
}

func errorResult(msg string) *sdk.CallToolResult {
	return &sdk.CallToolResult{IsError: true, Content: []sdk.Content{&sdk.TextContent{Text: msg}}}
}

// apiResource is one kind the cluster serves, as GET /api/v1/resources lists it.
type apiResource struct {
	Group      string   `json:"group"`
	Version    string   `json:"version"`
	Kind       string   `json:"kind"`
	Name       string   `json:"name"`
	Namespaced bool     `json:"namespaced"`
	ShortNames []string `json:"shortNames"`
	Verbs      []string `json:"verbs"`
}

// compactKinds turns GET /api/v1/resources into each kind's group,
// version, kind, resource name and scope, which the other tools take, so
// a cluster with thousands of kinds fits. The group argument keeps the
// kinds whose group has it in its name ("_core" the core group's), and
// kind those whose kind or resource name has it, case aside.
func compactKinds(args map[string]any, data []byte) ([]byte, error) {
	var resp struct {
		Data []apiResource `json:"data"`
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		return nil, fmt.Errorf("cannot read KubeGlass's answer: %w", err)
	}
	type entry struct {
		Group      string `json:"group"`
		Version    string `json:"version"`
		Kind       string `json:"kind"`
		Name       string `json:"name"`
		Namespaced bool   `json:"namespaced"`
	}
	group := strings.ToLower(argString(args["group"]))
	kind := strings.ToLower(argString(args["kind"]))
	kinds := make([]entry, 0, len(resp.Data))
	for _, r := range resp.Data {
		switch {
		case group == "_core" && r.Group != "",
			group != "_core" && !strings.Contains(strings.ToLower(r.Group), group),
			!strings.Contains(strings.ToLower(r.Kind), kind) && !strings.Contains(r.Name, kind):
			continue
		}
		kinds = append(kinds, entry{Group: r.Group, Version: r.Version, Kind: r.Kind, Name: r.Name, Namespaced: r.Namespaced})
	}
	return encodeJSON(map[string]any{"data": kinds})
}

// resolveKind replaces the kind argument (a resource name such as
// "deployments", its singular, a short name such as "deploy", or the Kind)
// with the group, version and resource of a kind the cluster serves and can
// list. Several groups can serve one name, such as events, or Calico's
// networkpolicies next to the built-in ones: the core group wins, then a
// group of Kubernetes' own (builtinGroup), then the first the cluster
// lists. get_resource without a group picks the same.
func resolveKind(ctx context.Context, c *Client, args map[string]any) error {
	kind := strings.ToLower(strings.TrimSpace(argString(args["kind"])))
	// None of it goes to the model, so it may be as large as any answer
	// a tool reads.
	data, err := c.doLimited(ctx, http.MethodGet, "/api/v1/resources", nil, maxRead)
	if err != nil {
		return err
	}
	var resp struct {
		Data []apiResource `json:"data"`
	}
	if err := json.Unmarshal(data, &resp); err != nil {
		return fmt.Errorf("cannot read the kinds the cluster serves: %w", err)
	}
	var found *apiResource
	for i := range resp.Data {
		r := &resp.Data[i]
		if !slices.Contains(r.Verbs, "list") || !matchesKind(r, kind) {
			continue
		}
		if found == nil || groupRank(r.Group) < groupRank(found.Group) {
			found = r
		}
	}
	if found == nil {
		return fmt.Errorf("the cluster serves no kind %q that can be listed; list_api_resources lists the ones it does", kind)
	}
	group := found.Group
	if group == "" {
		group = "_core"
	}
	delete(args, "kind")
	args["group"], args["version"], args["resource"] = group, found.Version, found.Name
	return nil
}

// groupRank orders the groups that serve one name: the core group, then
// Kubernetes' own groups (apps, networking.k8s.io, ...), then the others.
func groupRank(group string) int {
	switch {
	case group == "":
		return 0
	case !strings.Contains(group, ".") || strings.HasSuffix(group, ".k8s.io"):
		return 1
	default:
		return 2
	}
}

// coreGroup drops the group "_core", which list_custom_resources takes for
// the built-in types: KubeGlass names that group by leaving it out.
func coreGroup(_ context.Context, _ *Client, args map[string]any) error {
	if argString(args["group"]) == "_core" {
		delete(args, "group")
	}
	return nil
}

func matchesKind(r *apiResource, kind string) bool {
	return r.Name == kind || strings.EqualFold(r.Kind, kind) || slices.Contains(r.ShortNames, kind)
}

var tools = []tool{
	// Where to start.
	{
		name: "list_problems", method: http.MethodGet, paths: []string{"/api/v1/problems"},
		description: "What needs attention in the cluster now, errors first and then the newest: crash-looping, " +
			"unschedulable or failing pods (grouped under the Deployment, StatefulSet, DaemonSet or CronJob that owns them, with a count), " +
			"stuck rollouts, unavailable workloads, failed jobs, nodes that aren't ready or are under pressure, pending volume claims, " +
			"autoscalers that can't scale, disruption budgets that block drains, stuck namespaces, and failing cert-manager certificates " +
			"or Argo CD applications. Each row has the cluster's own message and since when, and may stand for several objects: \"count\" says how many, " +
			"\"owner\" is set for a workload's pods, and \"alike\" for five or more objects of a kind in a namespace with the same problem and cause and no owner, " +
			"such as bare pods that can't be scheduled, its \"names\" listing the first 20 of them and \"moreNames\" how many more there are. \"also\" lists the row's other problems and the " +
			"Services it leaves without ready endpoints, \"alerts\" its firing alerts, and \"change\" the last recorded change to it, to the " +
			"ConfigMaps and Secrets its pods read or to its Helm release before the problem began. Beside the rows, \"unavailable\" names what the user can't read, " +
			"and \"unanswered\" the kinds whose list got no answer, whose problems are missing and may be found by asking again; " +
			"\"alerts\" lists the firing alerts that name no object, and \"nodes\" counts the cluster's nodes and those that are ready, when the whole cluster was asked and the user may list nodes. " +
			"A cluster that doesn't answer is an error (api_unreachable), not an empty list.",
		params:  []param{namespace},
		whole:   true,
		convert: fewAlikeNames,
	},
	{
		name: "cluster_health", method: http.MethodGet, paths: []string{"/api/v1/cluster/health"},
		description: "Whether KubeGlass reaches the Kubernetes API server, as its background health check (every 30 seconds by default) last saw it: " +
			"status healthy, degraded (the last checks failed) or unreachable (three failed in a row; watches wait for it), the failures in a row and since when. " +
			"It says nothing about nodes or workloads: list_problems does.",
	},
	{
		name: "cluster_info", method: http.MethodGet, paths: []string{"/api/v1/cluster/info"},
		description: "Kubernetes version, distribution (EKS, GKE, k3s, ...), node count and installed capabilities.",
	},
	{
		name: "diagnose_workload", method: http.MethodPost, paths: []string{"/api/v1/diagnose"},
		description: "Find why a workload is unhealthy: follows owners down to pods, reads events, conditions and container states, and returns likely causes with fixes.",
		params: []param{
			required(oneOf(str("kind", "Kind of workload."), "Deployment", "StatefulSet", "DaemonSet", "Job", "Pod", "Service")),
			nameReq, namespaceReq,
		},
	},
	{
		name: "resource_tree", method: http.MethodGet,
		paths:       []string{"/api/v1/xray/namespaces/{namespace}/{resource}/{name}", "/api/v1/xray/{resource}/{name}"},
		description: "How a resource connects to others (owners, pods, services, ingresses, volumes), with the health of each.",
		params: []param{
			required(str("resource", "Resource type, plural (deployments, services, ...).")), nameReq, str("namespace", "Namespace, for namespaced resources."),
			str("group", "API group, for a custom resource whose plural a built-in kind also has, e.g. serving.knative.dev for a Knative Service. Leave it out for built-in kinds."),
		},
	},
	{
		name: "health_scan", method: http.MethodGet, paths: []string{"/api/v1/health-scan"},
		description: "Check how the cluster is set up against good practice (missing limits and probes, privileged pods, unused config, Services that select no pods, ...). What is broken right now is list_problems.",
		params:      []param{namespace, str("category", "Only this category of checks.")},
	},

	// Events and logs.
	{
		name: "list_events", method: http.MethodGet, paths: []string{"/api/v1/namespaces/{namespace}/events", "/api/v1/events"},
		description: "Kubernetes events: scheduling failures, image pull errors, OOM kills, failed probes. Name an object to get its events; with includeOwned, a workload's events come with those of its ReplicaSets, Jobs and Pods, which say why its pods fail.",
		params: []param{
			namespace,
			str("involvedKind", "Only events about objects of this kind, e.g. Deployment or Pod."),
			str("involvedName", "Only events about the object with this name."),
			flag("includeOwned", "Also the events of what the named object owns. Needs namespace, involvedKind and involvedName."),
		},
	},
	{
		name: "get_pod_logs", method: http.MethodGet, paths: []string{"/api/v1/namespaces/{namespace}/pods/{pod}/log"},
		description: "Recent log lines of a pod's container. Use previous=true for the container that crashed.",
		params: []param{
			namespaceReq, required(str("pod", "Pod name.")), str("container", "Container; needed when the pod has several."),
			orDefault(num("tailLines", "Number of lines from the end (default 100; 0 for the whole log)."), 100),
			num("sinceSeconds", "Only lines from the last this many seconds."),
			flag("previous", "Logs of the previous, terminated container."), flag("timestamps", "Start each line with its RFC 3339 time."),
		},
	},

	// Resources.
	{
		name: "list_resources", method: http.MethodGet, paths: []string{"/api/v1/objects/{group}/{version}/{resource}"},
		description: "List resources of one type, such as pods, deployments, statefulsets, jobs, cronjobs, services, ingresses or configmaps, " +
			"custom resources included: the type's API group (empty for the core group), version and resource name, and each object's name, " +
			"namespace and status (state, ready count, restarts, problem and the cluster's message). " +
			"get_resource reads one in full, given that group.",
		params:       []param{required(str("kind", "Resource type: plural (deployments), singular, short name (deploy) or Kind.")), namespace, str("labelSelector", "Label selector, e.g. app=web.")},
		resolve:      resolveKind,
		resolvePaths: []string{"/api/v1/resources"},
		convert:      compactObjects,
	},
	{
		name: "get_resource", method: http.MethodGet, paths: []string{"/api/v1/namespaces/{namespace}/{kind}/{name}", "/api/v1/cluster/{kind}/{name}"},
		description: "One resource in full, without managedFields: a namespaced one in its namespace, or a cluster-scoped one (nodes, persistentvolumes, " +
			"clusterroles, storageclasses, cluster-scoped custom resources) with no namespace. A type several API groups serve takes the group; " +
			"without it the built-in type wins. Secret values are hidden.",
		params: []param{
			required(str("kind", "Resource type, plural and lowercase.")),
			str("namespace", "Namespace, for namespaced resources. Leave it out for cluster-scoped ones."),
			nameReq,
			str("group", "API group, e.g. cert-manager.io, for a type several groups serve. \"_core\" or nothing is the built-in one."),
		},
		resolve: coreGroup,
		explain: func(args map[string]any, err *apiError) string {
			if err.code == "invalid_namespace" && argString(args["namespace"]) == "" {
				return argString(args["kind"]) + " are namespaced: give get_resource their namespace."
			}
			return ""
		},
	},
	{
		name: "list_custom_resources", method: http.MethodGet, paths: []string{"/api/v1/objects/{group}/{version}/{resource}"},
		description: "List objects of any type, including custom resources: the type's API group (empty for the core group), version and resource name, " +
			"and each object's name, namespace and status. Use \"_core\" as the group for built-in types. " +
			"get_resource reads one in full, given the same group.",
		params: []param{
			required(str("group", "API group, e.g. cert-manager.io.")), required(str("version", "API version, e.g. v1.")), required(str("resource", "Resource type, plural.")),
			namespace, str("labelSelector", "Label selector, e.g. app=web."),
		},
		convert: compactObjects,
	},
	{
		name: "list_api_resources", method: http.MethodGet, paths: []string{"/api/v1/resources"},
		description: "Every resource type the cluster serves, like kubectl api-resources: its API group (empty for built-in types), version, kind, " +
			"resource name (the plural the other tools take) and whether it is namespaced. group and kind narrow it on a cluster with thousands of kinds.",
		params: []param{
			filter(str("group", "Only the types whose API group has this in its name, such as aws or cert-manager.io. \"_core\" is the core group."), "a group (aws)"),
			filter(str("kind", "Only the types whose kind or resource name has this in it, such as bucket."), "a kind (bucket)"),
		},
		convert: compactKinds,
	},
	{
		name: "list_namespaces", method: http.MethodGet, paths: []string{"/api/v1/namespaces"},
		description: "Namespaces and their status.",
	},
	{
		name: "search", method: http.MethodPost, paths: []string{"/api/v1/search"},
		description: "Find objects of any built-in kind (workloads, pods, services, config, storage, RBAC, nodes, namespaces) by name, " +
			"namespace, label (key=value too), container image, state (crash, pending, oom) or IP address, with each one's status. " +
			"An address from a log line or an error finds the pod, Service, node, Ingress or EndpointSlice it belongs to, and a node's " +
			"name or IP also finds the pods on it. Every word of the query must match.",
		params: []param{required(str("query", "Words to look for.")), namespace},
	},
	{
		name: "resource_dependencies", method: http.MethodGet, paths: []string{"/api/v1/namespaces/{namespace}/resources/{kind}/{name}/dependencies"},
		description: "What a resource depends on and what depends on it.",
		params:      []param{namespaceReq, required(str("kind", "Kind, e.g. Deployment.")), nameReq},
	},

	// Nodes and usage.
	{
		name: "node_allocation", method: http.MethodGet, paths: []string{"/api/v1/nodes/{name}/allocation"},
		description: "CPU, memory and pods requested on a node compared with what it can hold.",
		params:      []param{nameReq},
	},
	{
		name: "top_nodes", method: http.MethodGet, paths: []string{"/api/v1/top/nodes"},
		description: "CPU and memory in use per node, like kubectl top nodes.",
	},
	{
		name: "top_pods", method: http.MethodGet, paths: []string{"/api/v1/top/pods"},
		description: "CPU and memory in use per pod, like kubectl top pods.",
		params:      []param{namespace, oneOf(str("sort", "Sort by."), "cpu", "memory")},
	},
	{
		name: "rightsizing", method: http.MethodGet, paths: []string{"/api/v1/rightsizing"},
		description: "Workloads whose CPU and memory requests are far from what they use, with suggested values.",
		params:      []param{namespace},
	},
	{
		name: "query_prometheus", method: http.MethodPost, paths: []string{"/api/v1/metrics/query"},
		description: "Run a PromQL query against the cluster's Prometheus.",
		params:      []param{required(str("query", "PromQL expression."))},
	},

	// Releases and delivery.
	{
		name: "list_helm_releases", method: http.MethodGet, paths: []string{"/api/v1/helm/releases"},
		description: "Helm releases with chart, version and status.", params: []param{namespace},
	},
	{
		name: "get_helm_release", method: http.MethodGet, paths: []string{"/api/v1/helm/releases/{namespace}/{name}"},
		description: "A Helm release with its rendered manifest and notes. The values of Secrets in the manifest are hidden (REDACTED); their keys show. " +
			"A manifest larger than 512 KiB gives way to the list of its objects (kind, name, namespace and template), which get_resource reads.",
		params:  []param{namespaceReq, nameReq},
		convert: helmRelease,
	},
	{
		name: "get_helm_values", method: http.MethodGet, paths: []string{"/api/v1/helm/releases/{namespace}/{name}/values"},
		description: "Values a Helm release was installed with, as given: nothing is hidden, and values can hold passwords, tokens and other secrets.",
		params:      []param{namespaceReq, nameReq},
	},
	{
		name: "get_helm_history", method: http.MethodGet, paths: []string{"/api/v1/helm/releases/{namespace}/{name}/history"},
		description: "Revisions of a Helm release.", params: []param{namespaceReq, nameReq},
	},
	{
		name: "list_gitops_apps", method: http.MethodGet, paths: []string{"/api/v1/gitops/providers/apps"},
		description: "Argo CD applications and Flux kustomizations and Helm releases, with sync and health, each with its rawKind and instanceId. " +
			"namespace, instance, provider, syncStatus and healthStatus narrow the list; use them on a cluster with many applications. " +
			"An empty list means none only without failed, which names each Argo CD or Flux installation whose list failed, with its status (403 when you may not list its kind); when every one was refused the tool answers 403.",
		params: []param{
			str("namespace", "Only applications whose object is in this namespace, such as argocd for most Argo CD Applications; not the namespace they deploy to."),
			str("instance", "Only applications of this Argo CD or Flux installation: its instanceId, such as argocd/argocd or flux/flux-system."),
			oneOf(str("provider", "Only Argo CD's applications, or only Flux's."), "argocd", "flux"),
			oneOf(str("syncStatus", "Only applications in this sync state."), "Synced", "OutOfSync", "Unknown"),
			oneOf(str("healthStatus", "Only applications in this health state."), "Healthy", "Degraded", "Progressing", "Suspended", "Missing", "Unknown"),
		},
		whole: true,
	},
	{
		name: "get_gitops_app_tree", method: http.MethodGet, paths: []string{"/api/v1/gitops/providers/apps/{namespace}/{name}/tree"},
		description: "Resources a GitOps application manages, with which ones are out of sync or unhealthy.",
		params: []param{
			namespaceReq, nameReq,
			oneOf(str("kind", "The application's rawKind. A Flux Kustomization and HelmRelease can share a namespace and name; without it, the Kustomization."), "Application", "Kustomization", "HelmRelease"),
			str("instance", "The application's instanceId, where several Argo CD or Flux installations run."),
		},
	},
	{
		name: "list_rollouts", method: http.MethodGet, paths: []string{"/api/v1/rollouts"},
		description: "Argo Rollouts with their canary or blue-green progress.", params: []param{namespace},
	},

	// Previews of changes. Each is a dry run: no argument turns it off,
	// and no tool makes the change.
	{
		name: "preview_apply", method: http.MethodPost, paths: []string{"/api/v1/apply"},
		description: "What applying a manifest would do, without changing anything, as kubectl apply --server-side --dry-run=server shows it: " +
			"KubeGlass sends each object to the API server as a server-side apply dry run, as the signed-in user, so validation, admission webhooks, " +
			"quotas and RBAC answer as they would for the real apply, and nothing is saved. Each object's result has its action (created, configured, " +
			"unchanged, skipped or error), the API server's message and reason when it refused it, conflict when fields it sets belong to another " +
			"field manager (Helm, Argo CD, kubectl), which the real apply would refuse, and before and after, the live object and what the API server " +
			"would store, for an object the apply would change (managedFields left out, Secret values REDACTED). failed counts the objects that would fail. " +
			"No tool applies the manifest.",
		params: []param{
			required(str("yaml", "The manifest: one or more objects as YAML or JSON, documents separated by --- lines.")),
			str("namespace", "Namespace for the objects that name none, as kubectl apply -n takes it. Leave empty for default."),
		},
		fixed:   url.Values{"dryRun": {"true"}},
		answers: []string{"apply_failed"},
	},
	{
		name: "preview_helm_upgrade", method: http.MethodPut, paths: []string{"/api/v1/helm/releases/{namespace}/{name}"},
		description: "What upgrading a Helm release would do, without changing anything, as helm upgrade --dry-run=server shows it: the release it would " +
			"make (chart, app version, revision), its rendered manifest and hooks with Secret values REDACTED, its notes, and config, the values it would " +
			"have as given (nothing in them is hidden). check is the API server's answer when KubeGlass sent each rendered object as a server-side apply " +
			"dry run: checked counts them, and problems lists those it refused, with its message (validation, admission webhooks, quotas, RBAC) and " +
			"conflicts, the fields other field managers own, which the upgrade would fail on; skipped and unchecked say why some weren't checked. " +
			"get_helm_release has the manifest the release has now, to compare. No tool upgrades the release.",
		params: []param{
			required(str("namespace", "The release's namespace.")), required(str("name", "The release's name.")),
			required(str("chartName", "The chart to upgrade to, as its repository names it.")),
			required(str("repoURL", "The chart repository's URL.")),
			str("version", "Chart version or constraint. Leave empty for the latest."),
			str("values", "Values to set, as YAML."),
			flag("reuseValues", "Start from the values the release has now, as helm upgrade --reuse-values does."),
			flag("resetThenReuseValues", "Start from the new chart's defaults, then the release's values, then values, as helm upgrade --reset-then-reuse-values does."),
		},
		// Only these, and dryRun always: never forceConflicts, wait or an
		// operation to follow.
		body: func(a map[string]any) any {
			out := map[string]any{"dryRun": true}
			for _, k := range []string{"chartName", "repoURL", "version", "values", "reuseValues", "resetThenReuseValues"} {
				if v, ok := a[k]; ok {
					out[k] = v
				}
			}
			return out
		},
		convert: helmRelease,
	},

	// Access and security.
	{
		name: "whoami", method: http.MethodGet, paths: []string{"/api/v1/authz/whoami"},
		description: "Which user and groups these tools act as.",
	},
	{
		name: "can_i", method: http.MethodPost, paths: []string{"/api/v1/authz/can-i"},
		description: "Whether the current user may do something, like kubectl auth can-i.",
		params:      []param{required(str("verb", "get, list, create, update, patch, delete, ...")), required(str("resource", "Resource type, plural.")), namespace},
		body: func(a map[string]any) any {
			return map[string]any{"checks": []map[string]any{{"verb": a["verb"], "resource": a["resource"], "namespace": a["namespace"]}}}
		},
	},
	{
		name: "who_can", method: http.MethodGet, paths: []string{"/api/v1/rbac/who-can-access"},
		description: "Users, groups and service accounts a binding allows to do something, matched as the API server's RBAC does. One with limitedTo may do it only to the objects named; RBAC can't limit create or deletecollection by name, so such roles don't count for them (namedRulesIgnored). notServed means the cluster serves no resource by that name, and servedAs names the one a short name or kind stands for: ask again with it. discoveryUnavailable means KubeGlass couldn't read which resources the cluster serves, so the list is what the rules say about the name. An empty list may mean nothing was readable: refused lists the bindings and roles you may not read, and unread the bindings to roles you may not read, so the answer may be partial.",
		params: []param{
			required(str("verb", "get, list, create, delete, ...")),
			required(str("resource", "Resource type, plural, as kubectl takes it: pods, deployments.apps, pods/log. Without a group it is the group kubectl picks.")),
			namespace,
		},
		whole: true,
	},
	{
		name: "network_policy_coverage", method: http.MethodGet, paths: []string{"/api/v1/security/netpol-coverage"},
		description: "How many pods network policies isolate for ingress and for egress, per namespace, and the workloads whose pods accept all ingress (ingressOpen) or may send anywhere (egressOpen). A policy counts for ingress when its policyTypes include Ingress, and for egress when they include Egress. Pods on the host's network, which policies don't apply to, are counted apart.",
	},
	{
		name: "list_images", method: http.MethodGet, paths: []string{"/api/v1/images"},
		description: "Container images running in the cluster and where.",
	},
	{
		name: "list_certificates", method: http.MethodGet, paths: []string{"/api/v1/certificates"},
		description: "TLS certificates (cert-manager and secrets) with issuer and expiry, the most urgent first. An empty list may mean nothing was readable: secretsRefused means you may not list Secrets, so only cert-manager's Certificates are listed; skippedNamespaces names the namespaces whose Secrets you may not list, and certManagerSkippedNamespaces those whose Certificates you may not list; certManager says whether cert-manager's Certificates were read (ok, notInstalled, forbidden or unavailable).",
	},
	{
		name: "policy_violations", method: http.MethodGet, paths: []string{"/api/v1/policy/violations"},
		description: "Gatekeeper and Kyverno policy violations and the resources involved, most severe first, with counts by severity, engine and action. An empty list is an all-clear only for an engine that was read: engines says for each whether it was (ok, notInstalled, forbidden or unavailable), and skippedConstraints, unavailableConstraints, skippedNamespaces, skippedClusterReports and clusterReportsUnavailable name what was left out. truncated names the Gatekeeper constraints that list only some of their violations.",
		params: []param{
			namespace,
			oneOf(str("engine", "Only this policy engine."), "gatekeeper", "kyverno"),
			oneOf(str("severity", "Only this severity; none for violations whose policy gives none."), "critical", "high", "medium", "low", "info", "none"),
		},
	},
	{
		name: "upgrade_readiness", method: http.MethodGet, paths: []string{"/api/v1/upgrade/readiness"},
		description: "What blocks the next Kubernetes upgrade, such as deprecated APIs still in use.",
	},

	// Alerts and history.
	{
		name: "list_changes", method: http.MethodGet, paths: []string{"/api/v1/changes"},
		description: "What people and tools changed recently, newest first: each change to a Deployment, StatefulSet, DaemonSet, CronJob, Service, Ingress, ConfigMap, Secret (keys only) or HorizontalPodAutoscaler, with the fields that changed, the field manager that changed them and, for changes made through KubeGlass, the user, and each revision of a Helm release (kind HelmRelease). KubeGlass records changes while it runs (the answer says since when); rollouts, Helm releases and config writes from before come from the cluster's own records (source replicasets, controllerrevisions, helm or metadata), where an update with fieldsUnknown says when and by whom but not what changed.",
		params: []param{
			namespace,
			oneOf(str("resource", "Only this kind."), "deployments", "statefulsets", "daemonsets", "cronjobs", "services", "ingresses", "configmaps", "secrets", "horizontalpodautoscalers", "helmreleases"),
			str("name", "Only the object with this name."),
			str("after", "Only changes after this RFC 3339 time."),
			flag("automatic", "Include changes controllers make on their own, such as an autoscaler setting replicas."),
			num("limit", "At most this many (default 200)."),
		},
	},
	{
		name: "firing_alerts", method: http.MethodGet, paths: []string{"/api/v1/metrics/alerts"},
		description: "Alerts firing in Prometheus Alertmanager.",
	},
	{
		name: "timeline", method: http.MethodGet, paths: []string{"/api/v1/timeline"},
		description: "What happened, newest first: the changes people and tools made to workloads, services, ingresses, config and autoscalers (source change, with the fields that changed and who made them), Kubernetes events, and containers that stopped. Events are kept for about an hour; changes for as long as KubeGlass keeps them (30 days by default), from what it recorded and, for rollouts, Helm releases and config writes, from the cluster's own records.",
		params:      []param{namespace, str("window", "How far back, e.g. 1h, 24h or 168h (the most)."), str("kind", "Only entries about this kind, e.g. Deployment."), flag("automatic", "Include changes controllers made on their own, such as an autoscaler setting replicas.")},
	},

	// Other clusters.
	{
		name: "list_clusters", method: http.MethodGet, paths: []string{"/api/v1/contexts"},
		description: "Clusters (kubeconfig contexts) KubeGlass knows. Every other tool but fleet_health and search_all_clusters takes one of them as its cluster argument.",
		allClusters: true,
	},
	{
		name: "fleet_health", method: http.MethodGet, paths: []string{"/api/v1/fleet/health"},
		description: "Health of every connected cluster.",
		allClusters: true,
	},
	{
		name: "search_all_clusters", method: http.MethodPost, paths: []string{"/api/v1/cross-cluster/search"},
		description: "Find resources by name or label in every connected cluster.",
		params:      []param{required(str("query", "Text to look for.")), namespace},
		allClusters: true,
	},
}
