// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"regexp"
	"strings"
)

// policy is the UI's Content-Security-Policy without frame-src. Scripts
// and workers come only from this server, with no inline script and no
// eval. Styles allow 'unsafe-inline' because Monaco and xterm add <style>
// elements at run time (a hash or nonce would make browsers ignore it);
// fonts and images allow data: for the assets Vite inlines, and images
// blob: for previews.
const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
	"img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; " +
	"object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

// frameOrigin is what frame-src takes from the extensions file: an origin
// and nothing that could end the directive or add a source.
var frameOrigin = regexp.MustCompile(`^https?://[a-z0-9.-]+(:[0-9]{1,5})?$`)

// ContentSecurityPolicy is sent with the UI's HTML. frameOrigins are the
// sites the extensions file's panels may show (its allowedOrigins); the
// page can frame exactly those, and nothing when there are none.
func ContentSecurityPolicy(frameOrigins []string) string {
	var sources []string
	for _, o := range frameOrigins {
		if frameOrigin.MatchString(o) {
			sources = append(sources, o)
		}
	}
	if len(sources) == 0 {
		return policy + "; frame-src 'none'"
	}
	return policy + "; frame-src " + strings.Join(sources, " ")
}
