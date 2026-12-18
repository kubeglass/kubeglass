// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/kubeglass/kubeglass/internal/util"
)

// maxManifestFetchSize is the largest manifest KubeGlass fetches from a URL.
const maxManifestFetchSize = 2 << 20

// errCodeManifestFetch is the error code of a manifest URL that can't be fetched.
const errCodeManifestFetch = "manifest_fetch_failed"

// maxManifestRedirects is how many redirects a manifest fetch follows.
const maxManifestRedirects = 5

// manifestTypes are the content types a manifest URL may answer with.
// Raw file hosts (GitHub, GitLab, gists) send YAML as text/plain, and
// object stores often as application/octet-stream; the body still has to
// read as YAML or JSON objects.
var manifestTypes = map[string]bool{
	"application/yaml": true, "application/x-yaml": true, "text/yaml": true, "text/x-yaml": true,
	"application/json": true, "text/json": true, "text/plain": true, "application/octet-stream": true,
}

// manifestClient fetches manifests: public addresses only (see
// util.PublicHTTPClient), and HTTPS all the way, redirects included.
var manifestClient = func() *http.Client {
	c := util.PublicHTTPClient(15 * time.Second)
	c.CheckRedirect = checkManifestRedirect
	return c
}()

func checkManifestRedirect(req *http.Request, via []*http.Request) error {
	if req.URL.Scheme != "https" {
		return errManifestFetch{"the URL redirects to a page that isn't HTTPS"}
	}
	if len(via) >= maxManifestRedirects {
		return errManifestFetch{"the URL redirects too many times"}
	}
	return nil
}

// errManifestFetch is a fetch failure whose message can be shown as is.
type errManifestFetch struct{ msg string }

func (e errManifestFetch) Error() string { return e.msg }

// ManifestFetchRequest is the JSON body for POST /api/v1/manifests/fetch.
type ManifestFetchRequest struct {
	URL string `json:"url"`
}

// handleFetchManifest downloads a manifest for the create dialog, so the
// browser doesn't need the file host to allow cross-origin requests.
//
//	POST /api/v1/manifests/fetch
//
// Request body: {"url": "https://..."}. Response: {"data": {"yaml": "..."}}.
//
// The URL must be HTTPS and reach a public address, and the file must be at
// most 2 MiB of YAML or JSON with at least one object. Nothing is applied:
// the dialog shows the text for review first.
func (h *Handler) handleFetchManifest(w http.ResponseWriter, r *http.Request) {
	var req ManifestFetchRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidBody, "request body must be JSON with a 'url' field")
		return
	}
	text, err := fetchManifest(r.Context(), manifestClient, req.URL)
	var shown errManifestFetch
	switch {
	case err == nil:
		writeJSON(w, http.StatusOK, Response{Data: map[string]string{"yaml": text}})
	case errors.As(err, &shown):
		writeError(w, r, http.StatusBadRequest, errCodeManifestFetch, shown.msg)
	case strings.Contains(err.Error(), "only public addresses"):
		writeError(w, r, http.StatusBadRequest, errCodeManifestFetch,
			"KubeGlass only fetches from public addresses, not from private networks or this machine")
	default:
		h.logger.Info().Err(err).Str("url", req.URL).Msg("Fetching a manifest failed")
		msg := "the URL could not be fetched; check that it is right and the server is up"
		if errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "Client.Timeout") {
			msg = "the server at the URL did not answer in time"
		}
		writeError(w, r, http.StatusBadGateway, errCodeManifestFetch, msg)
	}
}

// fetchManifest downloads rawURL with client and checks that it is a
// manifest. Errors of type errManifestFetch describe the URL or the file.
func fetchManifest(ctx context.Context, client *http.Client, rawURL string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	switch {
	case err != nil || u.Host == "":
		return "", errManifestFetch{"enter a full URL, such as https://example.com/app.yaml"}
	case u.Scheme != "https":
		return "", errManifestFetch{"only HTTPS URLs can be fetched"}
	case u.User != nil:
		return "", errManifestFetch{"the URL must not contain a user name or password"}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", errManifestFetch{"enter a full URL, such as https://example.com/app.yaml"}
	}
	req.Header.Set("Accept", "application/yaml, application/json;q=0.9, text/plain;q=0.8")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return "", errManifestFetch{fmt.Sprintf("the URL answered %s", resp.Status)}
	}
	if ct := resp.Header.Get("Content-Type"); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		if err != nil || (!manifestTypes[mt] && !strings.HasSuffix(mt, "+json") && !strings.HasSuffix(mt, "+yaml")) {
			return "", errManifestFetch{fmt.Sprintf("the URL returned %s, not YAML or JSON; for a file on GitHub or GitLab, use its Raw link", ct)}
		}
	}
	if resp.ContentLength > maxManifestFetchSize {
		return "", errManifestFetch{"the file is larger than 2 MiB"}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxManifestFetchSize+1))
	if err != nil {
		return "", err
	}
	if len(body) > maxManifestFetchSize {
		return "", errManifestFetch{"the file is larger than 2 MiB"}
	}
	if !utf8.Valid(body) || strings.ContainsRune(string(body), 0) {
		return "", errManifestFetch{"the file is not text, so it can't be YAML or JSON"}
	}
	text := string(body)
	for _, o := range readManifest(text) {
		if o.obj != nil {
			return text, nil
		}
	}
	return "", errManifestFetch{"the file holds no Kubernetes objects in YAML or JSON"}
}
