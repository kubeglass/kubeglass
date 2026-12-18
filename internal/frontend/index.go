// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"bytes"
	"html"
	"regexp"
)

// rootURL is an href or src attribute in index.html that holds a path on
// this server ("/assets/index-abc.js", "/favicon.svg"), not "//host".
var rootURL = regexp.MustCompile(`\s(?:href|src)="/[^/]`)

// Index is index.html as the server sends it from basePath, the path
// KubeGlass is served under ("" for the root, as config.AppConfig.BasePath).
// Vite writes the page's own URLs (scripts, styles, fonts to preload, icons,
// the manifest) as root paths; they get basePath in front. The scripts load
// everything else relative to themselves (web/vite.config.ts), so the same
// build works under any path. A meta tag tells the app its base path, which
// it reads for its router, API and WebSocket URLs
// (web/src/lib/base-path.ts); an inline script would need the
// Content-Security-Policy to allow one.
//
// Another tells it appVersion, the version of the binary that serves it
// (version.GetVersionInfo), which the account menu, Settings › About and
// What's new show (web/src/lib/app-version.ts). The binary embeds the UI
// it serves, so the two can't disagree, however the UI was built.
func Index(page []byte, basePath, appVersion string) []byte {
	if basePath != "" {
		page = rootURL.ReplaceAllFunc(page, func(m []byte) []byte {
			at := bytes.IndexByte(m, '"') + 1
			out := make([]byte, 0, len(m)+len(basePath))
			out = append(out, m[:at]...)
			out = append(out, basePath...)
			return append(out, m[at:]...)
		})
	}
	meta := `<head><meta name="kubeglass-base-path" content="` + html.EscapeString(basePath) + `">` +
		`<meta name="kubeglass-version" content="` + html.EscapeString(appVersion) + `">`
	return bytes.Replace(page, []byte("<head>"), []byte(meta), 1)
}
