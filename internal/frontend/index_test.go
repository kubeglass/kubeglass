// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"regexp"
	"strings"
	"testing"
)

// builtIndex is the shape of the index.html Vite builds.
const builtIndex = `<!doctype html>
<html lang="en" dir="ltr">
  <head>
    <meta charset="UTF-8" />
    <link rel="icon" href="/favicon.ico" sizes="32x32" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <title>KubeGlass</title>
    <style>html,body,#root{height:100%}</style>
    <script type="module" crossorigin src="/assets/index-HAS_4dbW.js"></script>
    <link rel="stylesheet" crossorigin href="/assets/index-BaGfgv2r.css">
    <link rel="preload" as="font" type="font/woff2" href="/assets/inter-latin-400-normal-C38fXH4l.woff2" crossorigin>
    <link rel="dns-prefetch" href="//cdn.example.com">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`

var pageURL = regexp.MustCompile(`\s(?:href|src)="([^"]*)"`)

func TestIndex_UnderABasePath(t *testing.T) {
	t.Parallel()
	page := string(Index([]byte(builtIndex), "/kubeglass", "v1.4.0"))
	if !strings.Contains(page, `<head><meta name="kubeglass-base-path" content="/kubeglass">`) {
		t.Errorf("no base path meta tag:\n%s", page)
	}
	urls := pageURL.FindAllStringSubmatch(page, -1)
	if len(urls) != 8 {
		t.Fatalf("found %d URLs, want 8", len(urls))
	}
	for _, m := range urls {
		u := m[1]
		if u == "//cdn.example.com" {
			continue
		}
		if !strings.HasPrefix(u, "/kubeglass/") {
			t.Errorf("%s isn't under /kubeglass/", u)
		}
	}
	for _, want := range []string{
		`src="/kubeglass/assets/index-HAS_4dbW.js"`,
		`href="/kubeglass/assets/index-BaGfgv2r.css"`,
		`href="/kubeglass/manifest.webmanifest"`,
		`href="/kubeglass/favicon.svg"`,
		`href="//cdn.example.com"`,
	} {
		if !strings.Contains(page, want) {
			t.Errorf("page lacks %s", want)
		}
	}
}

func TestIndex_AtTheRoot(t *testing.T) {
	t.Parallel()
	page := string(Index([]byte(builtIndex), "", "v1.4.0"))
	want := strings.Replace(builtIndex, "<head>", `<head><meta name="kubeglass-base-path" content=""><meta name="kubeglass-version" content="v1.4.0">`, 1)
	if page != want {
		t.Errorf("at the root only the meta tags should change:\n%s", page)
	}
}

// Every release build's UI called itself "dev": nothing gave the build the
// version, and What's new never showed. The server tells it the version it
// has itself.
func TestIndex_TellsTheAppItsVersion(t *testing.T) {
	t.Parallel()
	page := string(Index([]byte(builtIndex), "/kubeglass", `v1.4.0"><script>`))
	if !strings.Contains(page, `<meta name="kubeglass-version" content="v1.4.0&#34;&gt;&lt;script&gt;">`) {
		t.Errorf("the version isn't in its meta tag, escaped:\n%s", page)
	}
}
