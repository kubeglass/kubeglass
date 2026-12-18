// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

//
// This middleware implements RFC 7232 conditional requests using weak ETags.
// When a client sends an If-None-Match header matching the response ETag,
// the server returns 304 Not Modified without a body, saving bandwidth and
// reducing client-side JSON parsing overhead.
//
//

import (
	"bufio"
	"encoding/hex"
	"fmt"
	"hash/fnv"
	"net"
	"net/http"
	"strings"
	"sync"
)

// Configuration constants for ETag middleware.
const (
	// maxETagBodySize is the maximum response body size (in bytes) that will be
	// buffered for ETag computation. Responses larger than this are streamed
	// directly to the client without an ETag. 2 MB is a generous upper bound  -
	// most Kubernetes resource list responses are well under this limit.
	maxETagBodySize = 2 << 20 // 2 MB
)

// etagBufPool recycles byte buffers used for capturing response bodies.
// This amortizes allocation cost across requests and significantly reduces
// GC pressure under the sustained polling load typical of a dashboard.
//
// The initial capacity is 32 KB, which covers many smaller API responses
// (single resources, status endpoints) without reallocation. Larger resource
// list responses (often 64-256 KB) will cause the buffer to grow; the grown
// capacity is retained in the pool up to 64 KB for subsequent reuse.
var etagBufPool = sync.Pool{
	New: func() any {
		buf := make([]byte, 0, 32*1024) // start with 32 KB
		return &buf
	},
}

// ETagMiddleware adds weak ETag headers to GET/HEAD responses and honors
// If-None-Match conditional requests per RFC 7232.
//
// Placement in the middleware chain:
//
//	ETagMiddleware MUST be applied BEFORE CompressionMiddleware. ETags are
//	computed on the uncompressed body. If compression came first, the ETag
//	would reflect compressed bytes which vary by client Accept-Encoding,
//	defeating the purpose of conditional requests.
func ETagMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Only compute ETags for safe, idempotent methods.
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}

		// WebSocket upgrades are long-lived connections, not cacheable.
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			next.ServeHTTP(w, r)
			return
		}

		// Capture the client's conditional request header before calling the
		// downstream handler (which may modify request headers).
		ifNoneMatch := r.Header.Get("If-None-Match")

		// Borrow a buffer from the pool.
		bufp := etagBufPool.Get().(*[]byte)
		buf := (*bufp)[:0] // reset length, keep capacity

		ew := &etagResponseWriter{
			ResponseWriter: w,
			buf:            &buf,
			statusCode:     http.StatusOK, // default if WriteHeader is never called
		}

		next.ServeHTTP(ew, r)

		// Return the buffer to the pool when we're done, regardless of path.
		// Cap returned buffers at 64 KB to avoid holding excessively large
		// allocations (up to 2 MB * goroutine-count) in idle pool memory.
		defer func() {
			const maxPoolBufCap = 64 * 1024
			if cap(buf) <= maxPoolBufCap {
				*bufp = buf // preserve any grown capacity
				etagBufPool.Put(bufp)
			}
			// else: let the oversized buffer be GC'd
		}()

		// If the downstream handler already flushed or the buffer overflowed,
		// the response has been sent directly - nothing more to do.
		if ew.overflowed {
			return
		}

		body := *ew.buf

		// Skip ETag when the handler explicitly opted out of caching.
		if cc := w.Header().Get("Cache-Control"); strings.Contains(cc, "no-store") {
			ew.flushDirect()
			return
		}

		// Compute weak ETag: W/"<fnv64a-hex>"
		h := fnv.New64a()
		h.Write(body)
		etag := `W/"` + hex.EncodeToString(h.Sum(nil)) + `"`

		w.Header().Set("ETag", etag)

		// Check conditional request: does the client already have this version?
		if ifNoneMatch != "" && etagMatch(ifNoneMatch, etag) {
			// 304 must not contain a message body. Remove headers that describe
			// the body per RFC 7232 §4.1.
			w.Header().Del("Content-Type")
			w.Header().Del("Content-Length")
			w.WriteHeader(http.StatusNotModified)
			return
		}

		// No match - send the full response.
		w.WriteHeader(ew.statusCode)
		if len(body) > 0 {
			_, _ = w.Write(body)
		}
	})
}

// etagMatch checks whether the given If-None-Match header value contains
// the specified ETag. The header may contain a single value, a comma-separated
// list, or the wildcard "*". Comparison is performed per RFC 7232 §2.3.2
// (weak comparison - the W/ prefix is ignored for matching purposes).
//
// Returns true if any candidate in the header matches the given etag.
func etagMatch(ifNoneMatch, etag string) bool {
	// Wildcard matches everything.
	if strings.TrimSpace(ifNoneMatch) == "*" {
		return true
	}

	// Strip the weak prefix for comparison.
	normalize := func(s string) string {
		s = strings.TrimSpace(s)
		s = strings.TrimPrefix(s, "W/")
		return s
	}

	target := normalize(etag)

	// The header may be a comma-separated list of ETags.
	for _, candidate := range strings.Split(ifNoneMatch, ",") {
		if normalize(candidate) == target {
			return true
		}
	}
	return false
}

// etagResponseWriter - captures the status and body for ETag computation.

// etagResponseWriter wraps an [http.ResponseWriter] and buffers the response
// body up to [maxETagBodySize] bytes. If the body exceeds that limit, it falls
// through to direct writes on the underlying writer (overflowed = true).
//
// This buffering is necessary because ETags must be computed from the complete
// response body, but must be sent before the body in the HTTP headers.
type etagResponseWriter struct {
	http.ResponseWriter
	buf         *[]byte
	statusCode  int
	overflowed  bool
	wroteHeader bool
}

// WriteHeader captures the status code without writing it yet. The actual
// status is deferred until the ETag middleware decides whether to send 304.
func (ew *etagResponseWriter) WriteHeader(code int) {
	if ew.wroteHeader {
		return
	}
	ew.statusCode = code

	// If the handler signals a non-2xx response, flush immediately - ETags
	// only make sense for successful responses.
	if code < 200 || code >= 300 {
		ew.wroteHeader = true
		ew.overflowed = true
		ew.ResponseWriter.WriteHeader(code)
	}
}

// Write buffers bytes up to [maxETagBodySize], then overflows to direct
// writes on the underlying [http.ResponseWriter].
func (ew *etagResponseWriter) Write(b []byte) (int, error) {
	if ew.overflowed {
		return ew.ResponseWriter.Write(b)
	}

	// Check if appending would exceed the maximum buffer size.
	if len(*ew.buf)+len(b) > maxETagBodySize {
		// Overflow: flush everything accumulated so far, then switch to direct.
		ew.overflowed = true
		if !ew.wroteHeader {
			ew.wroteHeader = true
			ew.ResponseWriter.WriteHeader(ew.statusCode)
		}
		if len(*ew.buf) > 0 {
			_, _ = ew.ResponseWriter.Write(*ew.buf)
			*ew.buf = (*ew.buf)[:0]
		}
		return ew.ResponseWriter.Write(b)
	}

	*ew.buf = append(*ew.buf, b...)
	return len(b), nil
}

// Flush implements [http.Flusher] for handlers that stream their response.
// After Flush is called, the ETag middleware gives up on computing an ETag
// and all further writes go directly to the client.
func (ew *etagResponseWriter) Flush() {
	ew.flushDirect()
	if f, ok := ew.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// flushDirect writes the buffered status and body to the underlying writer.
func (ew *etagResponseWriter) flushDirect() {
	if ew.overflowed {
		return
	}
	ew.overflowed = true
	if !ew.wroteHeader {
		ew.wroteHeader = true
		ew.ResponseWriter.WriteHeader(ew.statusCode)
	}
	if len(*ew.buf) > 0 {
		_, _ = ew.ResponseWriter.Write(*ew.buf)
		*ew.buf = (*ew.buf)[:0]
	}
}

// Hijack implements [http.Hijacker] for WebSocket upgrade compatibility.
// When a downstream handler initiates a WebSocket upgrade, it needs to hijack
// the underlying TCP connection. Without this method, the type assertion to
// http.Hijacker would fail when the etagResponseWriter is in the chain.
func (ew *etagResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if h, ok := ew.ResponseWriter.(http.Hijacker); ok {
		return h.Hijack()
	}
	return nil, nil, fmt.Errorf("hijack not supported by underlying writer")
}

// Unwrap returns the underlying [http.ResponseWriter] so that middleware
// further down the chain can access it (e.g., for [http.Hijacker] assertions).
// This follows the convention established by the Go standard library.
func (ew *etagResponseWriter) Unwrap() http.ResponseWriter {
	return ew.ResponseWriter
}
