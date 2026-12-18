// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// The in-process client sends the handler what kubeglass mcp sends
// KubeGlass, as a request from this computer at localhost, under the base
// path, as the server would read it.
func TestInProcessClient_SendsToTheHandler(t *testing.T) {
	var got *http.Request
	var body string
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got, body = r, string(b)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"data":{"ok":true}}`))
	})
	c := NewInProcessClient(func() http.Handler { return h }, "/kubeglass/")
	data, err := c.do(onCluster(t.Context(), "kind-dev"), http.MethodPost, "/api/v1/search?x=1", map[string]any{"query": "web"})
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != `{"data":{"ok":true}}` {
		t.Errorf("answer = %s", data)
	}
	for what, pair := range map[string][2]string{
		"peer":         {got.RemoteAddr, "127.0.0.1:0"},
		"Host":         {got.Host, "localhost"},
		"request URI":  {got.RequestURI, "/kubeglass/api/v1/search?x=1"},
		"path":         {got.URL.Path, "/kubeglass/api/v1/search"},
		"URL host":     {got.URL.Host, ""},
		"Content-Type": {got.Header.Get("Content-Type"), "application/json"},
		"cluster":      {got.Header.Get(middleware.HeaderCluster), "kind-dev"},
		"token":        {got.Header.Get("Authorization"), ""},
		"body":         {body, `{"query":"web"}`},
	} {
		if pair[0] != pair[1] {
			t.Errorf("%s = %q, want %q", what, pair[0], pair[1])
		}
	}
	if !middleware.IsLoopbackAddr(got.RemoteAddr) {
		t.Errorf("peer %q isn't this computer", got.RemoteAddr)
	}

	// An error keeps its status and code.
	refuse := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"read_only","message":"KubeGlass is read-only"}`))
	})
	c = NewInProcessClient(func() http.Handler { return refuse }, "")
	_, err = c.do(t.Context(), http.MethodPost, "/api/v1/apply", map[string]any{})
	var answered *apiError
	if !errors.As(err, &answered) || answered.status != http.StatusForbidden || answered.code != "read_only" {
		t.Errorf("err = %v, want the 403 read_only", err)
	}
}

// A client that stops reading a large answer ends the handler's request,
// as closing a connection would, so it stops making the answer.
func TestInProcessClient_ClosingTheAnswerEndsTheRequest(t *testing.T) {
	ended := make(chan struct{})
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(ended)
		_, _ = w.Write(bytes.Repeat([]byte("x"), 4<<10))
		<-r.Context().Done()
	})
	c := NewInProcessClient(func() http.Handler { return h }, "")
	_, err := c.doLimited(t.Context(), http.MethodGet, "/api/v1/namespaces/shop/pods/web/log", nil, 1<<10)
	var tooLarge *tooLargeError
	if !errors.As(err, &tooLarge) {
		t.Fatalf("err = %v, want the answer too large", err)
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the handler's request didn't end when the client stopped reading")
	}
}

// A handler that panics is an error for the call, not a crash or a call
// that never ends.
func TestInProcessClient_HandlerPanics(t *testing.T) {
	h := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") })
	c := NewInProcessClient(func() http.Handler { return h }, "")
	if _, err := c.do(t.Context(), http.MethodGet, "/api/v1/namespaces", nil); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Errorf("err = %v, want the panic", err)
	}
	c = NewInProcessClient(func() http.Handler { return nil }, "")
	if _, err := c.do(t.Context(), http.MethodGet, "/api/v1/namespaces", nil); err == nil {
		t.Error("a client with no handler yet answered")
	}
}

// /mcp is stateless and answers JSON: no session to keep, and a GET says
// there is no stream to open. A name under .localhost reaches it, which
// the SDK's own Host check refuses; the server checks Host itself.
func TestHTTPHandler_StatelessJSON(t *testing.T) {
	kg := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":{"status":"healthy"}}`))
	}))
	t.Cleanup(kg.Close)
	srv := httptest.NewServer(HTTPHandler(NewClient(kg.URL, "")))
	t.Cleanup(srv.Close)

	post := func(t *testing.T, host, body string) (*http.Response, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, srv.URL, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Host = host
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp, string(b)
	}
	resp, text := post(t, "kubeglass.localhost:8090", `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"cluster_health","arguments":{}}}`)
	if resp.StatusCode != http.StatusOK || !strings.Contains(text, `healthy`) {
		t.Fatalf("tools/call = %d %s", resp.StatusCode, text)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Errorf("Content-Type = %q, want JSON", ct)
	}
	if id := resp.Header.Get("Mcp-Session-Id"); id != "" {
		t.Errorf("a session %q was kept", id)
	}

	get, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	get.Header.Set("Accept", "text/event-stream")
	gresp, err := http.DefaultClient.Do(get)
	if err != nil {
		t.Fatal(err)
	}
	_ = gresp.Body.Close()
	if gresp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET = %d, want 405", gresp.StatusCode)
	}
}
