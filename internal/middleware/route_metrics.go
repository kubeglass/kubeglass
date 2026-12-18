// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/kubeglass/kubeglass/internal/metrics"
)

// RouteMetrics counts and times the requests mux serves, in
// kubeglass_api_requests_total and kubeglass_api_request_duration_seconds.
// The path label is the route pattern, such as
// "/api/v1/namespaces/{namespace}/pods", so each route is one series however
// many names it is called with. Requests no route matches are "unmatched".
func RouteMetrics(mux *http.ServeMux) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, pattern := mux.Handler(r)
			if _, path, ok := strings.Cut(pattern, " "); ok {
				pattern = path
			}
			if pattern == "" {
				pattern = "unmatched"
			}
			sw := NewStatusWriter(w)
			start := time.Now()
			next.ServeHTTP(sw, r)
			metrics.RecordAPIRequest(r.Method, pattern, strconv.Itoa(sw.Code), time.Since(start).Seconds())
		})
	}
}
