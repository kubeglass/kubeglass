// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
)

// StatusWriter wraps an [http.ResponseWriter] to capture the HTTP status code
// and bytes written by downstream handlers, for the audit and route metrics
// middleware. RequestLogger has its own unexported responseWriter that does
// the same.
type StatusWriter struct {
	http.ResponseWriter

	// Code is the HTTP status code written by the handler.
	Code int

	// BytesWritten tracks the total number of bytes written to the response body.
	BytesWritten int

	// WroteHeader tracks whether WriteHeader has been called.
	WroteHeader bool
}

// NewStatusWriter wraps the given
// [http.ResponseWriter]. The Code field is initialized to 200
// ([http.StatusOK]) to match net/http's implicit behavior - if a handler
// calls Write without ever calling WriteHeader, the status is 200. Without
// this constructor a zero-value Code (0) can mislead callers that inspect
// Code before any write has occurred.
func NewStatusWriter(w http.ResponseWriter) *StatusWriter {
	return &StatusWriter{
		ResponseWriter: w,
		Code:           http.StatusOK,
	}
}

// WriteHeader captures the status code and delegates to the wrapped writer.
// If WriteHeader has already been called, the call is suppressed entirely,
// matching net/http's own behavior of ignoring duplicate WriteHeader calls
// and avoiding superfluous-WriteHeader log warnings from the standard library.
func (sw *StatusWriter) WriteHeader(code int) {
	if sw.WroteHeader {
		return
	}
	sw.Code = code
	sw.WroteHeader = true
	sw.ResponseWriter.WriteHeader(code)
}

// Write delegates to the wrapped writer. If WriteHeader has not been called
// yet, it implicitly sets the status to 200 (matching net/http behavior).
// The number of bytes successfully written is accumulated in BytesWritten.
func (sw *StatusWriter) Write(b []byte) (int, error) {
	if !sw.WroteHeader {
		sw.Code = http.StatusOK
		sw.WroteHeader = true
	}
	n, err := sw.ResponseWriter.Write(b)
	sw.BytesWritten += n
	return n, err
}

// Flush implements [http.Flusher] by delegating to the underlying
// [http.ResponseWriter] if it supports the interface. This prevents silent
// failures when StatusWriter is used in middleware chains with SSE or
// streaming handlers that call Flush.
func (sw *StatusWriter) Flush() {
	if f, ok := sw.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack implements [http.Hijacker] by delegating to the underlying
// [http.ResponseWriter] if it supports the interface. This prevents silent
// failures when StatusWriter is used in middleware chains with WebSocket
// handlers that call Hijack.
func (sw *StatusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := sw.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, fmt.Errorf("hijack not supported by underlying writer")
}

// Unwrap returns the underlying [http.ResponseWriter]. This method is required
// for Go 1.20+ [http.ResponseController] compatibility. ResponseController
// calls Unwrap() to reach the original writer's optional interfaces
// ([http.Flusher], [http.Hijacker]) without requiring explicit type assertions
// in every middleware wrapper in the chain.
func (sw *StatusWriter) Unwrap() http.ResponseWriter {
	return sw.ResponseWriter
}
