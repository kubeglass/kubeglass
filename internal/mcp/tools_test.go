// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// recorded is one request the fake KubeGlass received.
type recorded struct {
	method, uri, auth, body, cluster string
}

// connect starts a fake KubeGlass that gives every request the same answer,
// and an MCP client session against it.
func connect(t *testing.T, status int, response string) (*sdk.ClientSession, func() []recorded) {
	t.Helper()
	return connectRoutes(t, func(string) (int, string) { return status, response })
}

// connectRoutes is connect with an answer for each path.
func connectRoutes(t *testing.T, answer func(path string) (int, string)) (*sdk.ClientSession, func() []recorded) {
	t.Helper()
	var mu sync.Mutex
	var seen []recorded
	kg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		seen = append(seen, recorded{r.Method, r.URL.RequestURI(), r.Header.Get("Authorization"), string(b), r.Header.Get("X-KubeGlass-Cluster")})
		mu.Unlock()
		status, response := answer(r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(response))
	}))
	t.Cleanup(kg.Close)

	serverT, clientT := sdk.NewInMemoryTransports()
	if _, err := NewServer(NewClient(kg.URL, "secret-token")).Connect(t.Context(), serverT, nil); err != nil {
		t.Fatal(err)
	}
	cs, err := sdk.NewClient(&sdk.Implementation{Name: "test"}, nil).Connect(t.Context(), clientT, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	return cs, func() []recorded {
		mu.Lock()
		defer mu.Unlock()
		return append([]recorded(nil), seen...)
	}
}

func call(t *testing.T, cs *sdk.ClientSession, name string, args map[string]any) (string, bool) {
	t.Helper()
	res, err := cs.CallTool(t.Context(), &sdk.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return res.Content[0].(*sdk.TextContent).Text, res.IsError
}

func TestTools_BuildRequests(t *testing.T) {
	tests := []struct {
		tool     string
		args     map[string]any
		wantReq  string // method and URI
		wantBody string
	}{
		{"cluster_health", nil, "GET /api/v1/cluster/health", ""},
		{"list_events", nil, "GET /api/v1/events", ""},
		{"list_events", map[string]any{"namespace": "shop"}, "GET /api/v1/namespaces/shop/events", ""},
		{
			"get_pod_logs",
			map[string]any{"namespace": "shop", "pod": "web-1", "tailLines": 50, "previous": true},
			"GET /api/v1/namespaces/shop/pods/web-1/log?previous=true&tailLines=50", "",
		},
		// The tool's own default, not the API's 500 lines.
		{
			"get_pod_logs",
			map[string]any{"namespace": "shop", "pod": "web-1"},
			"GET /api/v1/namespaces/shop/pods/web-1/log?tailLines=100", "",
		},
		{
			"get_pod_logs",
			map[string]any{"namespace": "shop", "pod": "web-1", "sinceSeconds": 300, "timestamps": true},
			"GET /api/v1/namespaces/shop/pods/web-1/log?sinceSeconds=300&tailLines=100&timestamps=true", "",
		},
		// Path values are escaped, so an argument cannot change the route.
		{
			"get_resource",
			map[string]any{"kind": "pods", "namespace": "shop", "name": "a/../../b"},
			"GET /api/v1/namespaces/shop/pods/a%2F..%2F..%2Fb", "",
		},
		// Query values are escaped too.
		{
			"list_custom_resources",
			map[string]any{"group": "cert-manager.io", "version": "v1", "resource": "certificates", "namespace": "shop&x=1"},
			"GET /api/v1/objects/cert-manager.io/v1/certificates?namespace=shop%26x%3D1", "",
		},
		{
			"diagnose_workload",
			map[string]any{"kind": "Deployment", "name": "web", "namespace": "shop"},
			"POST /api/v1/diagnose", `{"kind":"Deployment","name":"web","namespace":"shop"}`,
		},
		{
			"can_i",
			map[string]any{"verb": "delete", "resource": "pods", "namespace": "shop"},
			"POST /api/v1/authz/can-i", `{"checks":[{"namespace":"shop","resource":"pods","verb":"delete"}]}`,
		},
		// The page's Who can, which matches roles as the API server does.
		{
			"who_can",
			map[string]any{"verb": "delete", "resource": "pods", "namespace": "shop"},
			"GET /api/v1/rbac/who-can-access?namespace=shop&resource=pods&verb=delete", "",
		},
	}
	for _, tt := range tests {
		t.Run(tt.tool, func(t *testing.T) {
			// Lists answer with objects, which the tools make compact.
			cs, seen := connectRoutes(t, func(path string) (int, string) {
				if strings.HasPrefix(path, "/api/v1/objects/") {
					return http.StatusOK, `{"data":[{"metadata":{"name":"web","uid":"u1"}}],"summaries":{"u1":{"ok":true}}}`
				}
				return http.StatusOK, `{"data":{"ok":true}}`
			})
			text, isErr := call(t, cs, tt.tool, tt.args)
			if isErr {
				t.Fatalf("tool error: %s", text)
			}
			reqs := seen()
			if len(reqs) != 1 {
				t.Fatalf("requests = %v", reqs)
			}
			if got := reqs[0].method + " " + reqs[0].uri; got != tt.wantReq {
				t.Errorf("request = %q, want %q", got, tt.wantReq)
			}
			if reqs[0].auth != "Bearer secret-token" {
				t.Errorf("Authorization = %q", reqs[0].auth)
			}
			if strings.TrimSpace(reqs[0].body) != tt.wantBody {
				t.Errorf("body = %s, want %s", reqs[0].body, tt.wantBody)
			}
			if !strings.Contains(text, `"ok":true`) {
				t.Errorf("result should be the unwrapped data, got %s", text)
			}
		})
	}
}

func TestTools_ReportAPIErrorsAndMissingArguments(t *testing.T) {
	cs, seen := connect(t, http.StatusForbidden, `{"error":"forbidden","message":"your Kubernetes permissions do not allow listing pods here"}`)

	text, isErr := call(t, cs, "list_events", map[string]any{"namespace": "shop"})
	if !isErr || !strings.Contains(text, "403") || !strings.Contains(text, "do not allow listing pods") {
		t.Errorf("got %q (error=%v), want the API's 403 message", text, isErr)
	}

	before := len(seen())
	text, isErr = call(t, cs, "get_pod_logs", map[string]any{"namespace": "shop"})
	if !isErr || !strings.Contains(text, "pod is required") {
		t.Errorf("got %q (error=%v), want a missing-argument error", text, isErr)
	}
	if len(seen()) != before {
		t.Error("a call with missing arguments should not reach KubeGlass")
	}
}

// get_resource without a namespace for a namespaced kind says to give
// one, not which URL to use.
func TestGetResource_NamespacedKindWithoutNamespace(t *testing.T) {
	cs, _ := connect(t, http.StatusBadRequest, `{"error":"invalid_namespace","message":"pods are namespaced; use /namespaces/{namespace}/..."}`)
	text, isErr := call(t, cs, "get_resource", map[string]any{"kind": "pods", "name": "web"})
	if !isErr || text != "pods are namespaced: give get_resource their namespace." {
		t.Errorf("got %q (error=%v)", text, isErr)
	}
}

func TestTools_AreReadOnlyAndDescribed(t *testing.T) {
	cs, _ := connect(t, http.StatusOK, `{}`)
	res, err := cs.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Tools) != len(tools) {
		t.Fatalf("listed %d tools, want %d", len(res.Tools), len(tools))
	}
	for _, tl := range res.Tools {
		if tl.Description == "" {
			t.Errorf("%s has no description", tl.Name)
		}
		if tl.Annotations == nil || !tl.Annotations.ReadOnlyHint {
			t.Errorf("%s is not marked read-only", tl.Name)
		}
		schema, _ := json.Marshal(tl.InputSchema)
		if !strings.Contains(string(schema), `"type":"object"`) {
			t.Errorf("%s input schema = %s", tl.Name, schema)
		}
	}
}

// resource_tree had no group, so an agent asking for a Knative Service's
// tree got the core Service's.
func TestResourceTree_PassesTheGroup(t *testing.T) {
	cs, seen := connect(t, http.StatusOK, `{"data":{"ok":true}}`)
	res, err := cs.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tl := range res.Tools {
		if tl.Name != "resource_tree" {
			continue
		}
		schema, _ := json.Marshal(tl.InputSchema)
		if !strings.Contains(string(schema), `"group":{`) {
			t.Errorf("resource_tree input schema has no group: %s", schema)
		}
	}
	args := map[string]any{"resource": "services", "name": "web", "namespace": "shop", "group": "serving.knative.dev"}
	if text, isErr := call(t, cs, "resource_tree", args); isErr {
		t.Fatalf("tool error: %s", text)
	}
	delete(args, "group")
	if text, isErr := call(t, cs, "resource_tree", args); isErr {
		t.Fatalf("tool error: %s", text)
	}
	reqs := seen()
	want := []string{"/api/v1/xray/namespaces/shop/services/web?group=serving.knative.dev", "/api/v1/xray/namespaces/shop/services/web"}
	if len(reqs) != len(want) {
		t.Fatalf("requests = %v", reqs)
	}
	for i, w := range want {
		if reqs[i].uri != w {
			t.Errorf("request %d = %q, want %q", i, reqs[i].uri, w)
		}
	}
}

// list_resources reads the kind's group and version from the kinds the
// cluster serves, then lists through /api/v1/objects, which answers with the
// objects in data like the other lists.
func TestListResources_ResolvesTheKind(t *testing.T) {
	const kinds = `{"data":[
		{"group":"","version":"v1","kind":"Event","name":"events","verbs":["list","watch"]},
		{"group":"events.k8s.io","version":"v1","kind":"Event","name":"events","verbs":["list"]},
		{"group":"apps","version":"v1","kind":"Deployment","name":"deployments","shortNames":["deploy"],"verbs":["get","list"]},
		{"group":"cert-manager.io","version":"v1","kind":"Certificate","name":"certificates","shortNames":["cert"],"verbs":["list"]},
		{"group":"authorization.k8s.io","version":"v1","kind":"SubjectAccessReview","name":"subjectaccessreviews","verbs":["create"]},
		{"group":"crd.projectcalico.org","version":"v1","kind":"NetworkPolicy","name":"networkpolicies","verbs":["list"]},
		{"group":"networking.k8s.io","version":"v1","kind":"NetworkPolicy","name":"networkpolicies","verbs":["list"]}
	]}`
	answer := func(path string) (int, string) {
		if path == "/api/v1/resources" {
			return http.StatusOK, kinds
		}
		return http.StatusOK, `{"data":[{"metadata":{"name":"web"}}],"summaries":{"uid-1":{"tone":"ok"}}}`
	}
	tests := []struct {
		args        map[string]any
		want, group string
	}{
		{map[string]any{"kind": "deployments"}, "GET /api/v1/objects/apps/v1/deployments", "apps"},
		{map[string]any{"kind": "Deployment", "namespace": "shop"}, "GET /api/v1/objects/apps/v1/deployments?namespace=shop", "apps"},
		{map[string]any{"kind": "deploy", "labelSelector": "app=web"}, "GET /api/v1/objects/apps/v1/deployments?labelSelector=app%3Dweb", "apps"},
		{map[string]any{"kind": "events"}, "GET /api/v1/objects/_core/v1/events", ""},
		{map[string]any{"kind": "cert"}, "GET /api/v1/objects/cert-manager.io/v1/certificates", "cert-manager.io"},
		// The built-in type, as get_resource reads it without a group.
		{map[string]any{"kind": "networkpolicies"}, "GET /api/v1/objects/networking.k8s.io/v1/networkpolicies", "networking.k8s.io"},
	}
	for _, tt := range tests {
		cs, seen := connectRoutes(t, answer)
		text, isErr := call(t, cs, "list_resources", tt.args)
		if isErr {
			t.Fatalf("%v: tool error: %s", tt.args, text)
		}
		reqs := seen()
		if len(reqs) != 2 || reqs[0].uri != "/api/v1/resources" {
			t.Fatalf("%v: requests = %v, want the kinds and then the list", tt.args, reqs)
		}
		if got := reqs[1].method + " " + reqs[1].uri; got != tt.want {
			t.Errorf("%v: request = %q, want %q", tt.args, got, tt.want)
		}
		if !strings.Contains(text, `"name":"web"`) || strings.Contains(text, "summaries") {
			t.Errorf("%v: result = %s, want the objects alone", tt.args, text)
		}
		// get_resource reads the same type, given this group.
		if !strings.Contains(text, `"group":"`+tt.group+`",`) || !strings.Contains(text, `"version":"v1"`) {
			t.Errorf("%v: result = %s, want group %q and version v1", tt.args, text, tt.group)
		}
	}

	for _, kind := range []string{"subjectaccessreviews", "nosuchkind"} {
		cs, seen := connectRoutes(t, answer)
		text, isErr := call(t, cs, "list_resources", map[string]any{"kind": kind})
		if !isErr || !strings.Contains(text, "list_api_resources") {
			t.Errorf("%s: got %q (error=%v), want an error that points to list_api_resources", kind, text, isErr)
		}
		if n := len(seen()); n != 1 {
			t.Errorf("%s: %d requests, want only the kinds", kind, n)
		}
	}
}

// get_helm_release passes no Secret values to the model, whether the
// KubeGlass it calls hashes them (as it does now) or not (an older one).
func TestGetHelmRelease_HidesSecretValues(t *testing.T) {
	manifest := "---\n# Source: db/templates/secret.yaml\napiVersion: v1\nkind: Secret\nmetadata:\n  name: db-auth\n" +
		"data:\n  postgres-password: c3VwZXItc2VjcmV0LXB3\nstringData:\n  admin-password: plain-text-admin-pw\n" +
		"---\n# Source: db/templates/svc.yaml\napiVersion: v1\nkind: Service\nmetadata:\n  name: db\n"
	hashed := strings.NewReplacer("c3VwZXItc2VjcmV0LXB3", "sha256:6e1bbbd39ab6", "plain-text-admin-pw", "sha256:0c6e7b1f0a42").Replace(manifest)
	for name, m := range map[string]string{"plain": manifest, "hashed": hashed} {
		body, _ := json.Marshal(map[string]any{"data": map[string]any{"name": "db", "namespace": "shop", "manifest": m, "notes": "kubectl get svc <name>"}})
		cs, _ := connect(t, http.StatusOK, string(body))
		text, isErr := call(t, cs, "get_helm_release", map[string]any{"namespace": "shop", "name": "db"})
		if isErr {
			t.Fatalf("%s: tool error: %s", name, text)
		}
		for _, value := range []string{"c3VwZXItc2VjcmV0LXB3", "super-secret-pw", "plain-text-admin-pw", "sha256:"} {
			if strings.Contains(text, value) {
				t.Errorf("%s: the tool result holds %q:\n%s", name, value, text)
			}
		}
		if !strings.Contains(text, "postgres-password: REDACTED") || !strings.Contains(text, "# Source: db/templates/svc.yaml") || !strings.Contains(text, "kubectl get svc <name>") {
			t.Errorf("%s: want the manifest with the Secret's keys and REDACTED, and the notes as written:\n%s", name, text)
		}
	}
}

// An answer larger than a tool passes on is an error that says so and how
// to ask for less, not the first part of it.
func TestTools_TooLargeAnswerIsAnError(t *testing.T) {
	var sb strings.Builder
	sb.WriteString(`{"data":[`)
	for i := range 6000 {
		if i > 0 {
			sb.WriteString(",")
		}
		sb.WriteString(`{"name":"web-` + strconv.Itoa(i) + `","namespace":"shop","status":"deployed","note":"` + strings.Repeat("y", 500) + `"}`)
	}
	sb.WriteString(`],"meta":{"total":6000}}`)
	cs, _ := connect(t, http.StatusOK, sb.String())
	text, isErr := call(t, cs, "list_helm_releases", nil)
	if !isErr || !strings.Contains(text, "512 KiB") || !strings.Contains(text, "namespace") || len(text) > 1000 {
		t.Errorf("a 3 MiB answer gave %d bytes (error=%v): %.300s; want an error that names the limit and the namespace argument", len(text), isErr, text)
	}
}

// listAnswer is the objects route's answer for n pods in shop, each in
// full as the API server has it.
func listAnswer(n int) string {
	var sb strings.Builder
	sb.WriteString(`{"data":[`)
	for i := range n {
		if i > 0 {
			sb.WriteString(",")
		}
		fmt.Fprintf(&sb, `{"apiVersion":"v1","kind":"Pod","metadata":{"name":"web-%d","namespace":"shop","uid":"uid-%d","labels":{"app":"web"}},`+
			`"spec":{"containers":[{"name":"app","image":"nginx","env":[{"name":"FILLER","value":"%s"}]}]},"status":{"phase":"Running"}}`, i, i, strings.Repeat("x", 600))
	}
	sb.WriteString(`],"summaries":{`)
	for i := range n {
		if i > 0 {
			sb.WriteString(",")
		}
		fmt.Fprintf(&sb, `"uid-%d":{"tone":"ok","state":"Running","ready":"1/1"}`, i)
	}
	sb.WriteString(`},"listVersion":"v1"}`)
	return sb.String()
}

// list_resources and list_custom_resources give each object's name,
// namespace and state, and leave the objects themselves to get_resource,
// so a list of thousands still fits.
func TestListResources_GiveNamesAndStates(t *testing.T) {
	kinds := `{"data":[{"group":"","version":"v1","kind":"Pod","name":"pods","verbs":["list"]}]}`
	big := listAnswer(4000)
	if len(big) < 3<<20 {
		t.Fatalf("the answer is %d bytes; the test wants more than 3 MiB", len(big))
	}
	cs, _ := connectRoutes(t, func(path string) (int, string) {
		if path == "/api/v1/resources" {
			return http.StatusOK, kinds
		}
		return http.StatusOK, big
	})
	for _, c := range []struct {
		tool string
		args map[string]any
	}{
		{"list_resources", map[string]any{"kind": "pods"}},
		{"list_custom_resources", map[string]any{"group": "_core", "version": "v1", "resource": "pods"}},
	} {
		text, isErr := call(t, cs, c.tool, c.args)
		if isErr {
			t.Fatalf("%s: %.300s", c.tool, text)
		}
		var answer struct {
			Group, Version, Resource string
			Objects                  []struct {
				Name, Namespace string
				Status          struct{ State, Ready string }
			}
		}
		if err := json.Unmarshal([]byte(text), &answer); err != nil {
			t.Fatalf("%s: %v: %.300s", c.tool, err, text)
		}
		if answer.Group != "" || answer.Version != "v1" || answer.Resource != "pods" {
			t.Errorf("%s: the objects are %s/%s %s, want v1 pods", c.tool, answer.Group, answer.Version, answer.Resource)
		}
		got := answer.Objects
		if len(got) != 4000 || got[3999].Name != "web-3999" || got[0].Namespace != "shop" || got[0].Status.State != "Running" || got[0].Status.Ready != "1/1" {
			t.Errorf("%s: %d objects, first %+v", c.tool, len(got), got[0])
		}
		if strings.Contains(text, "FILLER") || strings.Contains(text, "spec") {
			t.Errorf("%s: the result holds whole objects: %.300s", c.tool, text)
		}
	}
}

// A release whose manifest is too large for the model comes with the list
// of its objects instead, Secret values still hidden.
func TestGetHelmRelease_LargeManifestGivesItsObjects(t *testing.T) {
	var sb strings.Builder
	sb.WriteString("---\n# Source: big/templates/secret.yaml\napiVersion: v1\nkind: Secret\nmetadata:\n  name: big-auth\nstringData:\n  password: plain-text-admin-pw\n")
	for i := range 300 {
		fmt.Fprintf(&sb, "---\n# Source: big/templates/dashboards.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: dashboard-%d\n  namespace: monitoring\ndata:\n  d.json: %q\n", i, strings.Repeat("z", 3000))
	}
	body, _ := json.Marshal(map[string]any{"data": map[string]any{"name": "big", "namespace": "monitoring", "manifest": sb.String(), "notes": "Open Grafana.", "release": map[string]any{"chart": "big-1.0.0"}}})
	cs, _ := connect(t, http.StatusOK, string(body))
	text, isErr := call(t, cs, "get_helm_release", map[string]any{"namespace": "monitoring", "name": "big"})
	if isErr || len(text) > 512<<10 {
		t.Fatalf("got %d bytes (error=%v): %.300s", len(text), isErr, text)
	}
	for _, want := range []string{`"kind":"ConfigMap"`, `"name":"dashboard-299"`, `"source":"big/templates/dashboards.yaml"`, `"kind":"Secret"`, "Open Grafana.", "big-1.0.0", "get_resource"} {
		if !strings.Contains(text, want) {
			t.Errorf("the result lacks %s: %.500s", want, text)
		}
	}
	if strings.Contains(text, "plain-text-admin-pw") || strings.Contains(text, "zzzz") {
		t.Errorf("the result holds the manifest: %.300s", text)
	}
}

// The objects of a manifest too large to pass on are those Kubernetes
// reads: documents split after --- with CRLF or a comment, and every
// object of a JSON stream.
func TestManifestObjects_ReadsAsKubernetes(t *testing.T) {
	m := "---\r\n# Source: a/cm.yaml\r\napiVersion: v1\r\nkind: ConfigMap\r\nmetadata:\r\n  name: crlf\r\n" +
		"---#c\n# Source: a/comment.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: comment\n" +
		"---\n{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"json-1\"}}\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"json-2\",\"namespace\":\"shop\"}}\n"
	got := manifestObjects(m)
	want := []manifestObject{
		{Kind: "ConfigMap", Name: "crlf", Source: "a/cm.yaml"},
		{Kind: "ConfigMap", Name: "comment", Source: "a/comment.yaml"},
		{Kind: "ConfigMap", Name: "json-1"},
		{Kind: "Secret", Name: "json-2", Namespace: "shop"},
	}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("got  %+v\nwant %+v", got, want)
	}
}

// The instructions name tools the server has.
func TestInstructionsNameRealTools(t *testing.T) {
	names := map[string]bool{}
	for _, tl := range tools {
		names[tl.name] = true
	}
	for _, word := range regexp.MustCompile(`[a-z]+(?:_[a-z]+)+`).FindAllString(instructions, -1) {
		if !names[word] {
			t.Errorf("the instructions name %s, which is not a tool", word)
		}
	}
}

// Secrets written in JSON, with CRLF line ends or in a SecretList don't
// reach the model either.
func TestGetHelmRelease_HidesSecretValuesWrittenAnyWay(t *testing.T) {
	for name, m := range map[string]string{
		"crlf":        "---\n# Source: db/templates/secret.yaml\napiVersion: v1\r\nkind: Secret\r\nmetadata:\r\n  name: x\r\nstringData:\r\n  password: LEAKME\r\n",
		"json":        "---\n# Source: db/templates/secret.yaml\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"stringData\":{\"password\":\"LEAKME\"}}\n",
		"SecretList":  "---\napiVersion: v1\nkind: SecretList\nitems:\n- metadata:\n    name: x\n  stringData:\n    password: LEAKME\n",
		"json stream": "{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"c\"}}\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"stringData\":{\"password\":\"LEAKME\"}}\n",
		"NEL":         "---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u0085\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
		"---#":        "---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---#c\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	} {
		body, _ := json.Marshal(map[string]any{"data": map[string]any{"name": "db", "namespace": "shop", "manifest": m}})
		cs, _ := connect(t, http.StatusOK, string(body))
		text, isErr := call(t, cs, "get_helm_release", map[string]any{"namespace": "shop", "name": "db"})
		if isErr || strings.Contains(text, "LEAKME") || !strings.Contains(text, "password: REDACTED") {
			t.Errorf("%s: got (error=%v)\n%s", name, isErr, text)
		}
	}
}

// A tool sends KubeGlass only the arguments it declares: text in the
// cluster can't have the model ask for Secret values (showValues) or
// anything else the tool doesn't offer.
func TestTools_SendOnlyDeclaredArguments(t *testing.T) {
	cs, seen := connect(t, http.StatusOK, `{"data":{"kind":"Secret","data":{"password":"REDACTED"}}}`)
	for _, c := range []struct {
		tool string
		args map[string]any
		want string
	}{
		{"get_resource", map[string]any{"kind": "secrets", "namespace": "shop", "name": "db", "showValues": "true"}, "GET /api/v1/namespaces/shop/secrets/db"},
		{"get_helm_release", map[string]any{"namespace": "shop", "name": "db", "showValues": true}, "GET /api/v1/helm/releases/shop/db"},
		{"list_events", map[string]any{"namespace": "shop", "limit": 5, "fieldSelector": "x"}, "GET /api/v1/namespaces/shop/events"},
		{"diagnose_workload", map[string]any{"kind": "Pod", "name": "web", "namespace": "shop", "showValues": "true"}, `POST /api/v1/diagnose {"kind":"Pod","name":"web","namespace":"shop"}`},
	} {
		before := len(seen())
		if text, isErr := call(t, cs, c.tool, c.args); isErr {
			t.Fatalf("%s: %s", c.tool, text)
		}
		r := seen()[before]
		if got := strings.TrimSpace(r.method + " " + r.uri + " " + strings.TrimSpace(r.body)); got != c.want {
			t.Errorf("%s: sent %q, want %q", c.tool, got, c.want)
		}
	}
	for _, tl := range tools {
		for _, p := range tl.params {
			if strings.EqualFold(p.name, "showValues") {
				t.Errorf("%s declares showValues", tl.name)
			}
		}
	}
}

// get_resource reads what the lists point it to: cluster-scoped objects,
// without a namespace, and custom resources of a group.
func TestGetResource_ReadsClusterScopedAndGroupedObjects(t *testing.T) {
	cs, seen := connect(t, http.StatusOK, `{"data":{"kind":"Node","metadata":{"name":"n1"}}}`)
	for _, c := range []struct {
		args map[string]any
		want string
	}{
		{map[string]any{"kind": "nodes", "name": "n1"}, "/api/v1/cluster/nodes/n1"},
		{map[string]any{"kind": "clusterissuers", "group": "cert-manager.io", "name": "letsencrypt"}, "/api/v1/cluster/clusterissuers/letsencrypt?group=cert-manager.io"},
		{map[string]any{"kind": "certificates", "group": "cert-manager.io", "namespace": "shop", "name": "web-tls"}, "/api/v1/namespaces/shop/certificates/web-tls?group=cert-manager.io"},
		// The group list_custom_resources names the core group by.
		{map[string]any{"kind": "persistentvolumes", "group": "_core", "name": "pv-1"}, "/api/v1/cluster/persistentvolumes/pv-1"},
	} {
		before := len(seen())
		if text, isErr := call(t, cs, "get_resource", c.args); isErr {
			t.Fatalf("%v: %s", c.args, text)
		}
		if got := seen()[before].uri; got != c.want {
			t.Errorf("%v: GET %s, want %s", c.args, got, c.want)
		}
	}
}

// manyKinds is /api/v1/resources on a cluster with 3,000 custom kinds, as
// several large Crossplane providers make: more than 512 KiB.
func manyKinds(t *testing.T) string {
	t.Helper()
	var sb strings.Builder
	sb.WriteString(`{"data":[{"group":"","version":"v1","kind":"Pod","name":"pods","namespaced":true,"shortNames":["po"],"verbs":["create","delete","deletecollection","get","list","patch","update","watch"]}`)
	for i := range 3000 {
		fmt.Fprintf(&sb, `,{"group":"ec2.aws.upbound.io","version":"v1beta1","kind":"VPCEndpointThing%d","name":"vpcendpointthings%d","namespaced":false,"verbs":["delete","deletecollection","get","list","patch","create","update","watch"]}`, i, i)
	}
	sb.WriteString(`]}`)
	if sb.Len() <= 512<<10 {
		t.Fatalf("the kinds are %d bytes; the test wants more than 512 KiB", sb.Len())
	}
	return sb.String()
}

// A cluster with thousands of kinds still lists its pods, and its kinds:
// each one's group, version, kind, resource name and scope.
func TestTools_ManyKinds(t *testing.T) {
	kinds := manyKinds(t)
	cs, _ := connectRoutes(t, func(path string) (int, string) {
		if path == "/api/v1/resources" {
			return http.StatusOK, kinds
		}
		return http.StatusOK, `{"data":[{"metadata":{"name":"web","namespace":"shop","uid":"u1"}}],"summaries":{"u1":{"state":"Running"}}}`
	})
	text, isErr := call(t, cs, "list_resources", map[string]any{"kind": "pods", "namespace": "shop"})
	if isErr || !strings.Contains(text, `"name":"web"`) {
		t.Errorf("list_resources (error=%v): %.300s", isErr, text)
	}
	text, isErr = call(t, cs, "list_api_resources", nil)
	if isErr {
		t.Fatalf("list_api_resources: %.300s", text)
	}
	var got []map[string]any
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatalf("%v: %.300s", err, text)
	}
	want := map[string]any{"group": "ec2.aws.upbound.io", "version": "v1beta1", "kind": "VPCEndpointThing2999", "name": "vpcendpointthings2999", "namespaced": false}
	if len(got) != 3001 || fmt.Sprint(got[3000]) != fmt.Sprint(want) || got[0]["kind"] != "Pod" || got[0]["namespaced"] != true {
		t.Errorf("%d kinds, last %v, first %v", len(got), got[len(got)-1], got[0])
	}
}

// Objects without a uid, as PodMetrics are, have their summaries under
// namespace/name, and list_resources read them by uid only: they got no status.
func TestListResources_StatusOfObjectsWithoutUID(t *testing.T) {
	cs, _ := connectRoutes(t, func(path string) (int, string) {
		if path == "/api/v1/resources" {
			return http.StatusOK, `{"data":[{"group":"metrics.k8s.io","version":"v1beta1","kind":"PodMetrics","name":"pods","namespaced":true,"verbs":["get","list"]}]}`
		}
		return http.StatusOK, `{"data":[{"metadata":{"name":"web-1","namespace":"shop"}},{"metadata":{"name":"web-2","namespace":"shop"}}],"summaries":{"shop/web-1":{"state":"one"},"shop/web-2":{"state":"two"}}}`
	})
	text, isErr := call(t, cs, "list_resources", map[string]any{"kind": "PodMetrics", "namespace": "shop"})
	if isErr || !strings.Contains(text, `"state":"one"`) || !strings.Contains(text, `"state":"two"`) {
		t.Errorf("list_resources (error=%v): %.500s", isErr, text)
	}
}

// With 5,000 kinds, as Crossplane's AWS and Azure families make, the list
// of them is too large, and the error names the arguments that narrow
// it; a group or a kind then gives a list that fits.
func TestListAPIResources_Filters(t *testing.T) {
	var sb strings.Builder
	sb.WriteString(`{"data":[{"group":"","version":"v1","kind":"Pod","name":"pods","namespaced":true,"verbs":["get","list"]}`)
	for i := range 5000 {
		group := "ec2.aws.upbound.io"
		if i%2 == 1 {
			group = "network.azure.upbound.io"
		}
		fmt.Fprintf(&sb, `,{"group":"%s","version":"v1beta1","kind":"Thing%d","name":"things%d","namespaced":true,"verbs":["get","list","watch","create","update","patch","delete","deletecollection"]}`, group, i, i)
	}
	sb.WriteString(`]}`)
	kinds := sb.String()
	cs, seen := connect(t, http.StatusOK, kinds)

	text, isErr := call(t, cs, "list_api_resources", nil)
	if !isErr || !strings.Contains(text, "a group") || !strings.Contains(text, "a kind") || strings.Contains(text, "another tool") {
		t.Errorf("all 5,000 kinds gave (error=%v) %.300s; want an error that names group and kind", isErr, text)
	}
	for _, c := range []struct {
		args map[string]any
		n    int
		want string
	}{
		{map[string]any{"group": "AWS"}, 2500, "ec2.aws.upbound.io"},
		{map[string]any{"group": "_core"}, 1, `"kind":"Pod"`},
		{map[string]any{"kind": "thing4999"}, 1, `"name":"things4999"`},
		{map[string]any{"kind": "pods"}, 1, `"kind":"Pod"`},
		{map[string]any{"group": "azure", "kind": "thing1"}, 556, "network.azure.upbound.io"},
	} {
		text, isErr := call(t, cs, "list_api_resources", c.args)
		if isErr {
			t.Fatalf("%v: %.300s", c.args, text)
		}
		var got []map[string]any
		if err := json.Unmarshal([]byte(text), &got); err != nil {
			t.Fatalf("%v: %v: %.300s", c.args, err, text)
		}
		compact := strings.ReplaceAll(strings.ReplaceAll(text, " ", ""), "\n", "")
		if len(got) != c.n || !strings.Contains(compact, c.want) {
			t.Errorf("%v: %d kinds, want %d with %s: %.300s", c.args, len(got), c.n, c.want, text)
		}
	}
	for _, r := range seen() {
		if r.uri != "/api/v1/resources" {
			t.Errorf("request %s, want the filter applied by the tool", r.uri)
		}
	}
}

// An answer with more than data, such as who can's lists it couldn't read,
// reaches the assistant whole.
func TestTools_KeepWhatAnAnswerSaysBesideItsData(t *testing.T) {
	tests := []struct {
		tool     string
		args     map[string]any
		response string
		want     []string
	}{
		{
			"who_can",
			map[string]any{"verb": "delete", "resource": "pods"},
			`{"data":[{"subject":"jane"}],"refused":[{"kind":"ClusterRoles","reason":"forbidden"}]}`,
			[]string{`"refused"`, `"jane"`},
		},
		// With Argo CD's Applications refused, the empty list isn't "none".
		{
			"list_gitops_apps", nil,
			`{"data":[],"total":0,"failed":[{"instanceId":"argocd/argocd","provider":"argocd","status":403,"message":"applications.argoproj.io is forbidden"}]}`,
			[]string{`"failed"`, `"argocd/argocd"`},
		},
		{
			"list_problems", nil,
			`{"data":[{"name":"web"}],"alerts":[{"name":"Watchdog"}],"unavailable":["persistentvolumeclaims"],"unanswered":["jobs"],"nodes":{"ready":2,"total":3}}`,
			[]string{`"unavailable"`, `"persistentvolumeclaims"`, `"unanswered"`, `"jobs"`, `"Watchdog"`, `"nodes"`, `"web"`},
		},
	}
	for _, tt := range tests {
		t.Run(tt.tool, func(t *testing.T) {
			cs, _ := connect(t, http.StatusOK, tt.response)
			text, isErr := call(t, cs, tt.tool, tt.args)
			if isErr {
				t.Fatalf("tool error: %s", text)
			}
			for _, w := range tt.want {
				if !strings.Contains(text, w) {
					t.Errorf("answer = %s, want %s in it", text, w)
				}
			}
		})
	}
}

// list_gitops_apps takes the filters of GET /api/v1/gitops/providers/apps,
// so the assistant can ask for fewer applications, and each reaches the
// query under the route's name.
func TestListGitOpsApps_TakesTheRoutesFilters(t *testing.T) {
	filters := map[string]string{
		"namespace": "argocd", "instance": "argocd/argocd", "provider": "flux",
		"syncStatus": "OutOfSync", "healthStatus": "Degraded",
	}
	cs, seen := connect(t, http.StatusOK, `{"data":[],"total":0}`)
	res, err := cs.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(res.Tools, func(tl *sdk.Tool) bool { return tl.Name == "list_gitops_apps" })
	if i < 0 {
		t.Fatal("no list_gitops_apps tool")
	}
	schema, _ := json.Marshal(res.Tools[i].InputSchema)
	var declared struct {
		Properties map[string]struct {
			Description string   `json:"description"`
			Enum        []string `json:"enum"`
		} `json:"properties"`
		Required []string `json:"required"`
	}
	if err := json.Unmarshal(schema, &declared); err != nil {
		t.Fatal(err)
	}
	if len(declared.Required) > 0 {
		t.Errorf("required = %v, want every filter optional", declared.Required)
	}
	enums := map[string][]string{
		"provider":     {"argocd", "flux"},
		"syncStatus":   {"Synced", "OutOfSync", "Unknown"},
		"healthStatus": {"Healthy", "Degraded", "Progressing", "Suspended", "Missing", "Unknown"},
	}
	for name, value := range filters {
		p, ok := declared.Properties[name]
		if !ok || p.Description == "" {
			t.Errorf("list_gitops_apps doesn't declare %s with a description: %s", name, schema)
			continue
		}
		if want := enums[name]; !slices.Equal(p.Enum, want) {
			t.Errorf("%s takes %v, want %v", name, p.Enum, want)
		}

		before := len(seen())
		if text, isErr := call(t, cs, "list_gitops_apps", map[string]any{name: value}); isErr {
			t.Fatalf("%s: tool error: %s", name, text)
		}
		reqs := seen()[before:]
		want := "/api/v1/gitops/providers/apps?" + url.Values{name: {value}}.Encode()
		if len(reqs) != 1 || reqs[0].uri != want {
			t.Errorf("%s: requests = %v, want %s", name, reqs, want)
		}
	}
}

// A row of list_problems may stand for many objects: a workload's pods,
// or five or more alike bare pods. The description says how to tell, so
// an assistant doesn't read a fold of 600 pods as one pod.
func TestTools_ListProblemsSaysARowMayBeMany(t *testing.T) {
	t.Parallel()
	for _, tl := range tools {
		if tl.name != "list_problems" {
			continue
		}
		for _, field := range []string{`"count"`, `"owner"`, `"alike"`, `"names"`} {
			if !strings.Contains(tl.description, field) {
				t.Errorf("list_problems: the description doesn't name %s", field)
			}
		}
		if strings.Contains(tl.description, "One row per object") {
			t.Error("list_problems: says one row per object")
		}
	}
}

// A fold of 1,000 runner pods named them all, about 48 KB: ten such folds
// went past the 512 KiB the tools pass on, and list_problems answered an
// error instead of the problems. Each fold names its first few objects and
// says how many more there are.
func TestListProblems_NamesTheFirstFewOfAFold(t *testing.T) {
	t.Parallel()
	rows := make([]map[string]any, 12)
	for i := range rows {
		names := make([]string, 1000)
		for j := range names {
			names[j] = fmt.Sprintf("runner-%02d-project-12345-concurrent-0-%05d", i, j)
		}
		rows[i] = map[string]any{"kind": "Pod", "name": names[0], "count": 1200, "alike": map[string]any{"key": fmt.Sprintf("k%d", i), "names": names}}
	}
	response, _ := json.Marshal(map[string]any{"data": rows, "unavailable": []string{}, "alerts": []any{}})
	if len(response) <= maxResponse {
		t.Fatalf("the answer is %d bytes, want past %d", len(response), maxResponse)
	}
	cs, _ := connect(t, http.StatusOK, string(response))
	text, isErr := call(t, cs, "list_problems", nil)
	if isErr {
		t.Fatalf("tool error: %.300s", text)
	}
	var got struct {
		Data []struct {
			Count int `json:"count"`
			Alike struct {
				Key       string   `json:"key"`
				Names     []string `json:"names"`
				MoreNames int      `json:"moreNames"`
			} `json:"alike"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatalf("answer %.300s: %v", text, err)
	}
	if len(got.Data) != 12 {
		t.Fatalf("%d rows, want 12", len(got.Data))
	}
	a := got.Data[3].Alike
	if a.Key != "k3" || len(a.Names) != 20 || a.Names[0] != "runner-03-project-12345-concurrent-0-00000" || a.MoreNames != 1180 {
		t.Errorf("alike = %s with %d names, %d more; want k3's first 20 and 1,180 more of its 1,200", a.Key, len(a.Names), a.MoreNames)
	}
}

// An empty list from these tools may mean nothing could be read: each
// description names the field of the answer that says so, which the
// assistant gets whole.
func TestTools_SayWhatAnEmptyListMeans(t *testing.T) {
	t.Parallel()
	want := map[string][]string{
		"policy_violations": {"engines", "skippedNamespaces", "skippedConstraints", "unavailableConstraints", "skippedClusterReports", "clusterReportsUnavailable"},
		"list_certificates": {"secretsRefused", "skippedNamespaces", "certManager", "certManagerSkippedNamespaces"},
		"who_can":           {"refused", "unread", "notServed", "discoveryUnavailable"},
		"list_gitops_apps":  {"failed"},
		// Quoted, as its description quotes them: it says nodes in another sense too.
		"list_problems": {`"unavailable"`, `"unanswered"`, `"alerts"`, `"nodes"`},
	}
	for _, tl := range tools {
		for _, field := range want[tl.name] {
			if !strings.Contains(tl.description, field) {
				t.Errorf("%s: the description doesn't name %s", tl.name, field)
			}
		}
		// A Flux Kustomization and HelmRelease can share a name: the tree
		// tool asks for the one of the kind.
		if tl.name == "get_gitops_app_tree" && (!slices.ContainsFunc(tl.params, func(p param) bool { return p.name == "kind" }) || !slices.ContainsFunc(tl.params, func(p param) bool { return p.name == "instance" })) {
			t.Errorf("get_gitops_app_tree: params %v, want kind and instance", tl.params)
		}
		if tl.name == "policy_violations" {
			for _, p := range tl.params {
				if p.name == "severity" && (!slices.Contains(p.enum, "critical") || !slices.Contains(p.enum, "none")) {
					t.Errorf("policy_violations: severity takes %v, want critical and none among them", p.enum)
				}
			}
		}
	}
}

// A call that names a cluster asks KubeGlass about that one, with a name
// that isn't plain ASCII encoded as the header carries it, and a tool
// about every cluster takes no cluster argument.
func TestTools_AskTheClusterNamed(t *testing.T) {
	cs, seen := connect(t, http.StatusOK, `{"data":{"ok":true}}`)
	call(t, cs, "cluster_health", map[string]any{"cluster": "kind-dev"})
	call(t, cs, "list_events", map[string]any{"namespace": "shop", "cluster": "prod eu ü"})
	call(t, cs, "cluster_health", nil)
	got := seen()
	if len(got) != 3 {
		t.Fatalf("%d requests: %+v", len(got), got)
	}
	if got[0].cluster != "kind-dev" || got[0].uri != "/api/v1/cluster/health" {
		t.Errorf("first call: %+v", got[0])
	}
	if want := "UTF-8''prod%20eu%20%C3%BC"; got[1].cluster != want || strings.Contains(got[1].uri, "cluster") {
		t.Errorf("second call sent cluster %q to %s, want %q and no cluster in the query", got[1].cluster, got[1].uri, want)
	}
	if name, ok := middleware.HeaderName(got[1].cluster); !ok || name != "prod eu ü" {
		t.Errorf("the server reads %q (%v)", name, ok)
	}
	if got[2].cluster != "" {
		t.Errorf("a call without a cluster named %q", got[2].cluster)
	}

	res, err := cs.ListTools(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tl := range res.Tools {
		raw, _ := json.Marshal(tl.InputSchema)
		var schema struct {
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(raw, &schema); err != nil {
			t.Fatalf("%s: %v", tl.Name, err)
		}
		_, takes := schema.Properties["cluster"]
		all := tl.Name == "list_clusters" || tl.Name == "fleet_health" || tl.Name == "search_all_clusters"
		if takes == all {
			t.Errorf("%s: takes a cluster argument %v", tl.Name, takes)
		}
	}
}
