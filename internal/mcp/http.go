// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// HTTPHandler serves MCP over Streamable HTTP with the tools of
// NewServer, calling KubeGlass through client. It is stateless: each POST
// is one exchange, answered with JSON, and no session is kept between
// them, so a restart of KubeGlass loses nothing a client holds. GET and
// DELETE answer 405, which tells a client there is no stream to open.
//
// It checks no Host or Origin itself: whoever serves it does, before it
// (the SDK's own Host check would refuse names under .localhost).
func HTTPHandler(client *Client) http.Handler {
	srv := NewServer(client)
	return sdk.NewStreamableHTTPHandler(func(*http.Request) *sdk.Server { return srv }, &sdk.StreamableHTTPOptions{
		Stateless:                  true,
		JSONResponse:               true,
		DisableLocalhostProtection: true,
	})
}

// NewInProcessClient is a client that sends its requests to the handler
// handler returns, in this process, as requests from this computer: the
// whole of KubeGlass's router, so they pass through its sign-in, read-only
// mode and cluster middleware as kubeglass mcp's do. basePath is
// KubeGlass's base path ("" for none). handler is asked at each request,
// so the client can be made before the router is.
func NewInProcessClient(handler func() http.Handler, basePath string) *Client {
	return &Client{
		baseURL:    "http://localhost" + strings.TrimRight(basePath, "/"),
		httpClient: &http.Client{Timeout: 30 * time.Second, Transport: handlerTransport{handler: handler}},
	}
}

// inProcessPeer is the address in-process requests come from: this
// computer, which the /mcp route checks its callers are from.
const inProcessPeer = "127.0.0.1:0"

// handlerTransport is an http.RoundTripper that serves each request with
// a handler in this process. The answer streams through a pipe: the
// response comes back once the handler has written its status, and
// closing its body ends the handler's request, so a large answer the
// client stops reading doesn't keep being made.
type handlerTransport struct {
	handler func() http.Handler
}

func (t handlerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	h := t.handler()
	if h == nil {
		return nil, errors.New("KubeGlass isn't serving requests yet")
	}
	ctx, cancel := context.WithCancel(req.Context())
	in := req.Clone(ctx)
	// As the server reads a request: the host in Host, the URL a path.
	in.RemoteAddr = inProcessPeer
	in.Host = req.URL.Host
	in.RequestURI = req.URL.RequestURI()
	in.URL.Scheme, in.URL.Host = "", ""
	if in.Body == nil {
		in.Body = http.NoBody
	}
	pr, pw := io.Pipe()
	w := &pipeResponse{header: http.Header{}, body: pw, ready: make(chan struct{})}
	go func() {
		defer func() {
			if p := recover(); p != nil {
				w.WriteHeader(http.StatusInternalServerError)
				_ = pw.CloseWithError(fmt.Errorf("KubeGlass failed to answer: %v", p))
				return
			}
			w.WriteHeader(http.StatusOK) // a handler that wrote nothing answered 200
			_ = pw.Close()
		}()
		h.ServeHTTP(w, in)
	}()
	select {
	case <-w.ready:
	case <-ctx.Done():
		// The handler's writes fail from now on, so it doesn't wait for a
		// reader that is gone.
		_ = pr.CloseWithError(ctx.Err())
		cancel()
		return nil, ctx.Err()
	}
	return &http.Response{
		Status:        fmt.Sprintf("%d %s", w.status, http.StatusText(w.status)),
		StatusCode:    w.status,
		Proto:         "HTTP/1.1",
		ProtoMajor:    1,
		ProtoMinor:    1,
		Header:        w.sent,
		Body:          &cancelOnClose{ReadCloser: pr, cancel: cancel},
		ContentLength: -1,
		Request:       req,
	}, nil
}

// pipeResponse is the http.ResponseWriter of an in-process request: the
// status and headers as they were when the handler wrote its status, and
// the body through a pipe.
type pipeResponse struct {
	header http.Header
	body   *io.PipeWriter
	once   sync.Once
	ready  chan struct{}
	// status and sent are set once, before ready closes.
	status int
	sent   http.Header
}

func (w *pipeResponse) Header() http.Header { return w.header }

func (w *pipeResponse) WriteHeader(code int) {
	// 1xx answers come before the real one, which is still to come.
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		return
	}
	w.once.Do(func() {
		w.status, w.sent = code, w.header.Clone()
		close(w.ready)
	})
}

func (w *pipeResponse) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.body.Write(p)
}

// Flush does nothing: each write reaches the reader as it is made.
func (w *pipeResponse) Flush() {}

// cancelOnClose is a response body whose Close ends the handler's request.
type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *cancelOnClose) Close() error {
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}
