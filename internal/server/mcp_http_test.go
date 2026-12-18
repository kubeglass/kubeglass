// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/auth/oidctest"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	mcpserver "github.com/kubeglass/kubeglass/internal/mcp"
	"github.com/kubeglass/kubeglass/internal/store"
)

// mcpTestServer is the whole server in local mode, routes registered, on
// fake clients that hold objects, listening on a loopback port. edit
// changes its configuration first.
func mcpTestServer(t *testing.T, edit func(*config.AppConfig), objects ...runtime.Object) (*Server, *httptest.Server) {
	t.Helper()
	// In a pod KubeGlass listens on every interface by default.
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	cs := fake.NewSimpleClientset(objects...)
	km := k8s.NewTestKubeManager(cs, nil)
	k8s.RegisterTestClusterClient(km, "", cs, nil)
	cfg := &config.AppConfig{
		Port: 0, AuthMode: "local", Environment: "development", DataDir: t.TempDir(),
		RateLimit: 1000, RateBurst: 1000, MaxRequestBodySize: 1 << 20, MaxDynamicBodySize: 5 << 20,
	}
	if edit != nil {
		edit(cfg)
	}
	st, err := store.Open(cfg.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewServer(cfg, km, nil, st)
	if err != nil {
		_ = st.Close()
		t.Fatalf("NewServer: %v", err)
	}
	s.ui = testUI
	s.RegisterRoutes()
	srv := httptest.NewServer(s.router)
	t.Cleanup(func() {
		srv.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.Shutdown(ctx)
	})
	return s, srv
}

// mcpSession is an MCP client session with the server at endpoint, over
// Streamable HTTP.
func mcpSession(t *testing.T, endpoint string) *sdk.ClientSession {
	t.Helper()
	cs, err := sdk.NewClient(&sdk.Implementation{Name: "test"}, nil).Connect(t.Context(), &sdk.StreamableClientTransport{Endpoint: endpoint}, nil)
	if err != nil {
		t.Fatalf("connect to %s: %v", endpoint, err)
	}
	t.Cleanup(func() { _ = cs.Close() })
	return cs
}

// toolText is the text of a tool's answer, and whether it is an error.
func toolText(t *testing.T, cs *sdk.ClientSession, name string, args map[string]any) (string, bool) {
	t.Helper()
	res, err := cs.CallTool(t.Context(), &sdk.CallToolParams{Name: name, Arguments: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return res.Content[0].(*sdk.TextContent).Text, res.IsError
}

// In local mode on this computer an AI client reaches KubeGlass's tools
// at /mcp, under the base path too, and their calls go through the whole
// router to the cluster.
func TestMCPOverHTTP_ListsAndCallsTools(t *testing.T) {
	for _, base := range []string{"", "/kubeglass"} {
		t.Run("base path "+base, func(t *testing.T) {
			_, srv := mcpTestServer(t, func(c *config.AppConfig) { c.BasePath = base },
				&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}})
			cs := mcpSession(t, srv.URL+base+"/mcp")
			res, err := cs.ListTools(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			names := map[string]bool{}
			for _, tl := range res.Tools {
				names[tl.Name] = true
			}
			if len(names) != len(mcpserver.Paths()) || !names["list_namespaces"] || !names["preview_apply"] {
				t.Errorf("listed %d tools (%v), want the %d of kubeglass mcp", len(names), names, len(mcpserver.Paths()))
			}
			text, isErr := toolText(t, cs, "list_namespaces", nil)
			if isErr || !strings.Contains(text, `"name":"shop"`) {
				t.Errorf("list_namespaces = %s (error=%v), want the cluster's namespace shop", text, isErr)
			}
		})
	}
}

// The previews reach their handlers in read-only mode, which lets dry
// runs through: an empty manifest and a bad chart name get the handlers'
// own answers, not read-only's refusal.
func TestMCPOverHTTP_PreviewsWorkReadOnly(t *testing.T) {
	_, srv := mcpTestServer(t, func(c *config.AppConfig) { c.ReadOnly = true })
	cs := mcpSession(t, srv.URL+"/mcp")
	text, isErr := toolText(t, cs, "preview_apply", map[string]any{"yaml": " "})
	if !isErr || !strings.Contains(text, "YAML content must not be empty") {
		t.Errorf("preview_apply = %s (error=%v), want the apply handler's 400", text, isErr)
	}
	text, isErr = toolText(t, cs, "preview_helm_upgrade", map[string]any{
		"namespace": "shop", "name": "web", "chartName": "not a chart!", "repoURL": "https://charts.example.com",
	})
	if !isErr || !strings.Contains(text, "chart name") {
		t.Errorf("preview_helm_upgrade = %s (error=%v), want the upgrade handler's 400", text, isErr)
	}
}

// mcpRequest is a tools/list request to /mcp from this computer's
// loopback address, for localhost, as an AI client sends it, changed by
// edit.
func mcpRequest(edit func(*http.Request)) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}`))
	r.RemoteAddr = "127.0.0.1:52000"
	r.Host = "localhost:8090"
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Accept", "application/json, text/event-stream")
	if edit != nil {
		edit(r)
	}
	return r
}

// errorAnswer is the error code and message of a JSON error answer.
func errorAnswer(t *testing.T, rec *httptest.ResponseRecorder) (code, message string) {
	t.Helper()
	var e struct{ Error, Message string }
	if err := json.Unmarshal(rec.Body.Bytes(), &e); err != nil {
		t.Fatalf("HTTP %d %q: %v", rec.Code, rec.Body.String(), err)
	}
	return e.Error, e.Message
}

// /mcp has no sign-in, so it answers only a program on this computer: not
// another computer, a proxy, a page on another site (Origin), or a name
// that isn't this computer's (DNS rebinding).
func TestMCPOverHTTP_RefusesWhatIsntThisComputer(t *testing.T) {
	s, _ := mcpTestServer(t, nil)
	serve := func(r *http.Request) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		s.router.ServeHTTP(rec, r)
		return rec
	}
	for _, c := range []struct {
		name string
		edit func(*http.Request)
	}{
		{"no Origin", nil},
		{"a page on this computer", func(r *http.Request) { r.Header.Set("Origin", "http://localhost:5173") }},
		{"a name under .localhost", func(r *http.Request) { r.Host = "kubeglass.localhost:8090" }},
		{"IPv6 loopback", func(r *http.Request) { r.RemoteAddr, r.Host = "[::1]:52000", "[::1]:8090" }},
	} {
		if rec := serve(mcpRequest(c.edit)); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"preview_apply"`) {
			t.Errorf("%s: HTTP %d %s, want the tools", c.name, rec.Code, rec.Body.String())
		}
	}
	for _, c := range []struct {
		name, says string
		edit       func(*http.Request)
	}{
		{"another computer", "not other computers", func(r *http.Request) { r.RemoteAddr = "192.168.1.20:52000" }},
		{"a LAN address as Host", "not at 192.168.1.5:8090", func(r *http.Request) { r.Host = "192.168.1.5:8090" }},
		{"a page on another site", "not one from https://attacker.example", func(r *http.Request) { r.Header.Set("Origin", "https://attacker.example") }},
		{"a sandboxed page", "not one from null", func(r *http.Request) { r.Header.Set("Origin", "null") }},
		{"X-Forwarded-For", "X-Forwarded-For", func(r *http.Request) { r.Header.Set("X-Forwarded-For", "203.0.113.9") }},
		{"Forwarded", "Forwarded", func(r *http.Request) { r.Header.Set("Forwarded", "for=203.0.113.9") }},
		{"Via", "Via", func(r *http.Request) { r.Header.Set("Via", "1.1 proxy") }},
		{"X-Real-IP", "X-Real-IP", func(r *http.Request) { r.Header.Set("X-Real-IP", "203.0.113.9") }},
	} {
		rec := serve(mcpRequest(c.edit))
		if rec.Code != http.StatusForbidden {
			t.Errorf("%s: HTTP %d %s, want 403", c.name, rec.Code, rec.Body.String())
			continue
		}
		if code, msg := errorAnswer(t, rec); code != "mcp_http_refused" || !strings.Contains(msg, c.says) {
			t.Errorf("%s: %s %q, want mcp_http_refused saying %q", c.name, code, msg, c.says)
		}
	}
	// A name that isn't this computer's is refused before, by the host
	// guard of local mode.
	if rec := serve(mcpRequest(func(r *http.Request) { r.Host = "kubeglass.example.com" })); rec.Code != http.StatusForbidden {
		t.Errorf("Host kubeglass.example.com: HTTP %d %s, want 403", rec.Code, rec.Body.String())
	}
}

// Where other computers could reach KubeGlass without signing in, or it
// has a sign-in /mcp doesn't do, /mcp answers 404 saying why, and
// cluster/info tells the Settings page.
func TestMCPOverHTTP_OffUnlessLocalModeOnThisComputer(t *testing.T) {
	type info struct {
		Data struct {
			MCPHTTP    *bool  `json:"mcpHttp"`
			MCPHTTPOff string `json:"mcpHttpOff"`
		} `json:"data"`
	}
	clusterInfo := func(t *testing.T, srv *httptest.Server) info {
		t.Helper()
		resp, err := http.Get(srv.URL + "/api/v1/cluster/info")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var got info
		if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || got.Data.MCPHTTP == nil {
			t.Fatalf("cluster/info HTTP %d: %v, mcpHttp %v", resp.StatusCode, err, got.Data.MCPHTTP)
		}
		return got
	}

	_, on := mcpTestServer(t, nil)
	if got := clusterInfo(t, on); !*got.Data.MCPHTTP || got.Data.MCPHTTPOff != "" {
		t.Errorf("local mode on this computer: mcpHttp %v, mcpHttpOff %q; want on", *got.Data.MCPHTTP, got.Data.MCPHTTPOff)
	}

	exposed, exposedSrv := mcpTestServer(t, func(c *config.AppConfig) { c.BindAddress = "0.0.0.0" })
	rec := httptest.NewRecorder()
	exposed.router.ServeHTTP(rec, mcpRequest(nil))
	if code, msg := errorAnswer(t, rec); rec.Code != http.StatusNotFound || code != "mcp_http_off" || !strings.Contains(msg, "0.0.0.0") || !strings.Contains(msg, "bind_address") {
		t.Errorf("listening on every interface: HTTP %d %s %q, want 404 mcp_http_off naming the address and bind_address", rec.Code, code, msg)
	}
	if got := clusterInfo(t, exposedSrv); *got.Data.MCPHTTP || got.Data.MCPHTTPOff != mcpHTTPOffExposed {
		t.Errorf("listening on every interface: mcpHttp %v, mcpHttpOff %q; want off, %q", *got.Data.MCPHTTP, got.Data.MCPHTTPOff, mcpHTTPOffExposed)
	}

	idp := oidctest.New()
	idp.Start()
	t.Cleanup(idp.Close)
	oidc := loginTestServer(t, &config.AppConfig{
		AuthMode: "oidc", OIDCIssuerURL: idp.URL, OIDCClientID: "kubeglass",
		OIDCRedirectURL: "http://127.0.0.1:8090/auth/callback", OIDCScopes: "openid email", OIDCUserClaim: "email",
		RateLimit: 1000, RateBurst: 1000, BindAddress: "127.0.0.1",
	})
	oidc.ui = testUI
	oidc.RegisterRoutes()
	for _, method := range []string{http.MethodPost, http.MethodGet} {
		r := mcpRequest(nil)
		r.Method = method
		rec := httptest.NewRecorder()
		oidc.router.ServeHTTP(rec, r)
		if code, msg := errorAnswer(t, rec); rec.Code != http.StatusNotFound || code != "mcp_http_off" || !strings.Contains(msg, "auth_mode local") {
			t.Errorf("oidc mode, %s: HTTP %d %s %q, want 404 mcp_http_off naming auth_mode local", method, rec.Code, code, msg)
		}
	}
	if code, why := oidc.mcpHTTPOff(); code != mcpHTTPOffAuthMode || !strings.Contains(why, "kubeglass mcp") {
		t.Errorf("oidc mode: off %q, why %q", code, why)
	}
}
