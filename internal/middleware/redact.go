// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"net/url"
	"strings"
)

// secretQueryParams are query parameters whose values must not reach the
// logs: sid carries the browser session's ID on WebSocket URLs, code and
// state the authorization code and its state on the sign-in callback, and
// the others are token names no URL should carry.
var secretQueryParams = map[string]bool{
	"sid": true, "code": true, "state": true,
	"token": true, "access_token": true, "id_token": true, "refresh_token": true, "id_token_hint": true,
}

// RedactQuery returns a raw query string with the values of secret
// parameters replaced, for logging. The rest is left as it came.
func RedactQuery(raw string) string {
	if raw == "" {
		return raw
	}
	parts := strings.Split(raw, "&")
	changed := false
	for i, part := range parts {
		key, _, _ := strings.Cut(part, "=")
		if k, err := url.QueryUnescape(key); err == nil {
			key = k
		}
		if secretQueryParams[key] {
			parts[i] = key + "=redacted"
			changed = true
		}
	}
	if !changed {
		return raw
	}
	return strings.Join(parts, "&")
}

// RedactURI is RedactQuery for a request URI (path and query).
func RedactURI(uri string) string {
	path, query, ok := strings.Cut(uri, "?")
	if !ok {
		return uri
	}
	return path + "?" + RedactQuery(query)
}
