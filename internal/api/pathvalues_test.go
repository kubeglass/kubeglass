// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import "net/http"

// withPathValues sets path wildcards on a request, for tests that call a
// handler directly instead of through a mux.
func withPathValues(r *http.Request, values map[string]string) *http.Request {
	for k, v := range values {
		r.SetPathValue(k, v)
	}
	return r
}
