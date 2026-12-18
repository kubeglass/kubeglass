// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// One request for a list in each of several namespaces.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// PerNamespacePattern is the route that answers a list for each of
// several namespaces.
const PerNamespacePattern = "GET /api/v1/per-namespace"

const (
	// namespacePlaceholder stands for the namespace in a per-namespace path.
	namespacePlaceholder = "{namespace}"
	// namespacedPathPrefix is how a per-namespace path that names the
	// namespace in its path starts.
	namespacedPathPrefix = "/api/v1/namespaces/" + namespacePlaceholder + "/"
	// objectsPattern is the route that lists any kind.
	objectsPattern = "GET /api/v1/objects/{group}/{version}/{resource}"
	// maxPerNamespaceAnswer is the most of one namespace's answer a
	// per-namespace request holds, and maxPerNamespaceTotal the most of all
	// of them; a namespace past either answers 413 answer_too_large, and
	// the browser asks for it alone.
	maxPerNamespaceAnswer = 16 << 20
	maxPerNamespaceTotal  = 32 << 20
	// maxPerNamespacePath bounds the path a per-namespace request repeats.
	maxPerNamespacePath = 2048
)

// perNamespaceRoutes are the lists a per-namespace request may ask for
// with the namespace as namespace=: those the web app asks for in every
// allowed namespace (Problems, the change log, events, any kind's list).
// A namespace's typed lists (GET /api/v1/namespaces/{namespace}/pods and
// the like) take it in the path (namespacedListRoute). Each runs as the
// user, as the outer request was let through the API's middleware: none
// of them is a KubeGlass admin's (middleware.RequireAdmin) or a change,
// which that middleware would check again.
var perNamespaceRoutes = map[string]bool{
	"GET /api/v1/problems": true,
	"GET /api/v1/changes":  true,
	"GET /api/v1/events":   true,
	objectsPattern:         true,
}

// perNamespaceRoute reports whether a per-namespace request may ask for
// the route pattern: one of perNamespaceRoutes, or a namespace's typed list.
func perNamespaceRoute(pattern string) bool {
	return perNamespaceRoutes[pattern] || namespacedListRoute(pattern)
}

// namespacedListRoute reports whether pattern is a namespace's typed list,
// GET /api/v1/namespaces/{namespace}/<resource>.
func namespacedListRoute(pattern string) bool {
	rest, ok := strings.CutPrefix(pattern, "GET /api/v1/namespaces/{namespace}/")
	return ok && rest != "" && !strings.ContainsAny(rest, "/{")
}

// errPlaceholder is a per-namespace path whose {namespace} doesn't name
// the namespace: anywhere else each namespace would run the same list.
var errPlaceholder = errors.New("path must name the namespace once, with {namespace}: as the path segment after /namespaces/ or as the value of namespace=")

// perNamespaceTemplate is a per-namespace path, decoded once: what is
// checked is what each namespace's request runs.
type perNamespaceTemplate struct {
	u     *url.URL
	query url.Values
	// inPath: the namespace goes in the path, after /namespaces/; or else
	// as the value of namespace=.
	inPath bool
}

// parsePerNamespacePath parses raw, a per-namespace path, refusing one
// that doesn't name the namespace once, with {namespace}, where a list
// takes it: escaped (%7Bnamespace%7D), it would be one more where the
// route didn't look. A path with dot segments, empty segments or escapes
// in it is refused too, as it routes to another list than it names.
func parsePerNamespacePath(raw string) (perNamespaceTemplate, error) {
	if strings.Count(raw, namespacePlaceholder) != 1 {
		return perNamespaceTemplate{}, errPlaceholder
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || u.Opaque != "" || u.Fragment != "" || strings.Contains(raw, "#") || !strings.HasPrefix(u.Path, "/api/v1/") {
		return perNamespaceTemplate{}, fmt.Errorf("path %q is not an API path", raw)
	}
	// {namespace} itself sets RawPath; an escape is a % in the path.
	if rawPath, _, _ := strings.Cut(raw, "?"); strings.Contains(rawPath, "%") || path.Clean(u.Path) != u.Path {
		return perNamespaceTemplate{}, fmt.Errorf("path %q must name its list plainly, without escapes or empty or dot segments", raw)
	}
	query, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return perNamespaceTemplate{}, errPlaceholder
	}
	count := strings.Count(u.Path, namespacePlaceholder)
	for key, values := range query {
		if strings.Contains(key, namespacePlaceholder) {
			return perNamespaceTemplate{}, errPlaceholder
		}
		for _, v := range values {
			count += strings.Count(v, namespacePlaceholder)
		}
	}
	if count != 1 {
		return perNamespaceTemplate{}, errPlaceholder
	}
	t := perNamespaceTemplate{u: u, query: query, inPath: strings.Contains(u.Path, namespacePlaceholder)}
	if t.inPath {
		if !strings.HasPrefix(u.Path, namespacedPathPrefix) {
			return perNamespaceTemplate{}, errPlaceholder
		}
	} else if got := query["namespace"]; len(got) != 1 || got[0] != namespacePlaceholder {
		return perNamespaceTemplate{}, errPlaceholder
	}
	return t, nil
}

// forNamespace is the template's URL for namespace ns, a DNS label.
func (t perNamespaceTemplate) forNamespace(ns string) *url.URL {
	u := *t.u
	if t.inPath {
		u.Path = strings.Replace(u.Path, namespacePlaceholder, ns, 1)
		return &u
	}
	query := make(url.Values, len(t.query))
	for key, values := range t.query {
		query[key] = slices.Clone(values)
	}
	query.Set("namespace", ns)
	u.RawQuery = query.Encode()
	return &u
}

// PerNamespaceAnswer is one namespace's answer in GET /api/v1/per-namespace.
type PerNamespaceAnswer struct {
	Namespace string `json:"namespace"`
	Status    int    `json:"status"`
	// Body is the route's answer: its JSON, or its text as a string.
	Body json.RawMessage `json:"body"`
	// RetryAfter is the answer's Retry-After header, for a 429.
	RetryAfter string `json:"retryAfter,omitempty"`
}

// perNamespace answers a GET for each of several namespaces in one
// request, as the user, each as its route would on its own:
//
//	GET /api/v1/per-namespace?path=/api/v1/problems?namespace={namespace}&namespaces=shop,blog
//
// path is the request with {namespace} where the namespace goes, once,
// as the path segment after /namespaces/ or as the value of namespace=,
// and namespaces says which (at most 100, each once). The answers come in
// their order, written as they are ready: {"data": [{"namespace",
// "status", "body"}]}. A user limited to 50 namespaces made the Overview
// send about 1,000 requests a minute, one per namespace for each list.
// Each namespace still counts as a request against the client's rate
// limit, so one request can't buy a hundred lists, and the answers keep
// at most maxPerNamespaceTotal bytes in all. The namespaces answer by the
// request's deadline less answerMargin: one still running then answers
// 504 and one not started 503, and the others keep their answers, which a
// single slow namespace took with it when the request's deadline answered
// for all. Only the lists the web app asks for per namespace may be asked
// for (perNamespaceRoute), and of namespaced kinds only (namespaced).
func perNamespace(mux *http.ServeMux, namespaced func(r *http.Request, group, resource string) bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw := r.URL.Query().Get("path")
		if len(raw) > maxPerNamespacePath {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, "path is too long")
			return
		}
		tmpl, err := parsePerNamespacePath(raw)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
			return
		}
		asked, ok := namespacesParam(w, r)
		if !ok {
			return
		}
		namespaces := eachOnce(asked)
		if len(namespaces) == 0 {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, "namespaces names no namespace")
			return
		}
		ctx, cancel := answerBy(r)
		defer cancel()
		// The namespaces' lists, and those of the requests beside this one,
		// read each list from the API server once (listFromAPIServer).
		ctx = withSharedLists(ctx)
		requests := make([]*http.Request, len(namespaces))
		for i, ns := range namespaces {
			sub, err := perNamespaceRequest(r.WithContext(ctx), mux, tmpl.forNamespace(ns), tmpl.inPath, namespaced)
			if err != nil {
				writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, err.Error())
				return
			}
			requests[i] = sub
		}
		run := newPerNamespaceRun(w, namespaces)
		run.answerAll(ctx, mux, requests)
		run.end()
	}
}

// namespacedKind reports whether the cluster of r keeps resource of group
// in namespaces; true when it doesn't know the resource, whose list then
// answers for itself.
func (h *Handler) namespacedKind(r *http.Request, group, resource string) bool {
	res, err := h.resolveResource(r.Context(), resource, group)
	return err != nil || res.namespaced
}

// eachOnce is namespaces with each once, in their first order.
func eachOnce(namespaces []string) []string {
	seen := make(map[string]bool, len(namespaces))
	out := make([]string, 0, len(namespaces))
	for _, ns := range namespaces {
		if !seen[ns] {
			seen[ns] = true
			out = append(out, ns)
		}
	}
	return out
}

// perNamespaceRequest is the request for one namespace's answer: a GET of
// u with the user's context and headers, refused unless its route is a
// list a per-namespace request may ask for, one that takes the namespace
// where u puts it (inPath), and of a namespaced kind.
func perNamespaceRequest(r *http.Request, mux *http.ServeMux, u *url.URL, inPath bool, namespaced func(r *http.Request, group, resource string) bool) (*http.Request, error) {
	sub := r.Clone(r.Context())
	sub.URL = u
	sub.RequestURI = u.RequestURI()
	sub.Body = http.NoBody
	sub.ContentLength = 0
	// Each answer is whole: conditional and compressed answers are the outer request's.
	sub.Header.Del("If-None-Match")
	sub.Header.Del("Accept-Encoding")
	_, pattern := mux.Handler(sub)
	if (inPath && !namespacedListRoute(pattern)) || (!inPath && !perNamespaceRoutes[pattern]) {
		return nil, fmt.Errorf("path %q is not a list a per-namespace request may ask for", u.Path)
	}
	if pattern == objectsPattern && namespaced != nil {
		// /api/v1/objects/{group}/{version}/{resource}: a kind in no
		// namespace would be the same whole list for each.
		parts := strings.Split(strings.TrimPrefix(u.Path, "/api/v1/objects/"), "/")
		if len(parts) != 3 {
			return nil, fmt.Errorf("path %q is not a list a per-namespace request may ask for", u.Path)
		}
		group := parts[0]
		if group == "_core" {
			group = ""
		}
		if !namespaced(sub, group, parts[2]) {
			return nil, fmt.Errorf("%s are in no namespace: list them once", parts[2])
		}
	}
	return sub, nil
}

// perNamespaceRun writes a per-namespace answer: each namespace's in the
// order asked for, as soon as the ones before it are written, and keeps
// count of the bytes the answers may still take.
type perNamespaceRun struct {
	mu         sync.Mutex
	w          http.ResponseWriter
	namespaces []string
	ready      map[int]PerNamespaceAnswer
	next       int
	left       int64
	// started marks the namespaces whose request runs; ended, that the
	// answer is closed, so a namespace still running is left out.
	started []bool
	ended   bool
}

func newPerNamespaceRun(w http.ResponseWriter, namespaces []string) *perNamespaceRun {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"data":[`))
	return &perNamespaceRun{w: w, namespaces: namespaces, ready: map[int]PerNamespaceAnswer{}, left: maxPerNamespaceTotal, started: make([]bool, len(namespaces))}
}

// take keeps n bytes of answers, if there is room for them.
func (run *perNamespaceRun) take(n int64) bool {
	run.mu.Lock()
	defer run.mu.Unlock()
	if n > run.left {
		return false
	}
	run.left -= n
	return true
}

// give back n bytes taken for an answer that isn't kept.
func (run *perNamespaceRun) give(n int64) {
	run.mu.Lock()
	run.left += n
	run.mu.Unlock()
}

// answerAll answers each namespace, namespaceListsAtOnce at a time, until
// they all have or ctx ends. Each counts against the client's rate limit,
// all at once (middleware.ChargeNamespaces): those past what the bucket
// holds answer 429 at once, with when to ask again.
func (run *perNamespaceRun) answerAll(ctx context.Context, mux *http.ServeMux, requests []*http.Request) {
	charged, wait := middleware.ChargeNamespaces(ctx, len(requests))
	slots := make(chan struct{}, namespaceListsAtOnce)
	var wg sync.WaitGroup
	for i, sub := range requests {
		ns := run.namespaces[i]
		if i >= charged {
			run.finish(i, rateLimited(ns, wait))
			continue
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			break
		}
		run.mu.Lock()
		run.started[i] = true
		run.mu.Unlock()
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			if answer, inTime := answerOf(ns, mux, sub, run); inTime {
				run.finish(i, answer)
			}
		}()
	}
	all := make(chan struct{})
	go func() {
		wg.Wait()
		close(all)
	}()
	select {
	case <-all:
	case <-ctx.Done():
	}
}

// rateLimited is a namespace's answer when the client's rate limit had no
// room for it, wait being how long until it has.
func rateLimited(namespace string, wait time.Duration) PerNamespaceAnswer {
	return PerNamespaceAnswer{
		Namespace: namespace, Status: http.StatusTooManyRequests,
		Body:       apiErrorJSON("rate_limited", "rate limit exceeded: each namespace counts as a request; ask for this one again after Retry-After"),
		RetryAfter: strconv.Itoa(max(1, int(math.Ceil(wait.Seconds())))),
	}
}

// finish keeps namespace i's answer, and writes it, and the ones after it
// that are ready, once every one before it is written.
func (run *perNamespaceRun) finish(i int, answer PerNamespaceAnswer) {
	run.mu.Lock()
	defer run.mu.Unlock()
	if run.ended {
		return
	}
	run.ready[i] = answer
	for {
		a, ok := run.ready[run.next]
		if !ok {
			return
		}
		delete(run.ready, run.next)
		run.write(a)
		run.next++
	}
}

// end answers the namespaces that got no answer, and closes the envelope:
// one still running answers 504, one that never started 503.
func (run *perNamespaceRun) end() {
	run.mu.Lock()
	defer run.mu.Unlock()
	for ; run.next < len(run.namespaces); run.next++ {
		a, ok := run.ready[run.next]
		switch {
		case ok:
		case run.started[run.next]:
			a = PerNamespaceAnswer{Namespace: run.namespaces[run.next], Status: http.StatusGatewayTimeout, Body: apiErrorJSON(ErrCodeTimeout, "this namespace's answer didn't come in time; ask for it alone")}
		default:
			a = PerNamespaceAnswer{Namespace: run.namespaces[run.next], Status: http.StatusServiceUnavailable, Body: apiErrorJSON(ErrCodeRequestTimeout, "the request ended before this namespace's turn; ask for it again")}
		}
		run.write(a)
	}
	run.ended = true
	run.ready = nil
	_, _ = run.w.Write([]byte(`]}`))
}

// write writes one answer of the envelope, its body as it came; run.mu
// is held.
func (run *perNamespaceRun) write(a PerNamespaceAnswer) {
	if run.next > 0 {
		_, _ = run.w.Write([]byte(","))
	}
	head, _ := json.Marshal(struct {
		Namespace  string `json:"namespace"`
		Status     int    `json:"status"`
		RetryAfter string `json:"retryAfter,omitempty"`
	}{a.Namespace, a.Status, a.RetryAfter})
	// {"namespace":…,"status":…} with ,"body":<body> before its last brace.
	_, _ = run.w.Write(head[:len(head)-1])
	_, _ = run.w.Write([]byte(`,"body":`))
	_, _ = run.w.Write(a.Body)
	_, _ = run.w.Write([]byte(`}`))
}

// answerOf runs one namespace's request and keeps its answer, within the
// bytes run has room for. It runs beside the request's own goroutine, so a
// panic is caught here: it is that namespace's 500. inTime is false when
// the request's context ended before the list returned: what it answered
// then is what it made of being cut off (a 200 with no body, or a canceled
// error), so end answers it 504, as one still running.
func answerOf(namespace string, mux *http.ServeMux, sub *http.Request, run *perNamespaceRun) (answer PerNamespaceAnswer, inTime bool) {
	rec := &answerRecorder{header: http.Header{}, status: http.StatusOK, run: run}
	defer func() {
		if p := recover(); p != nil {
			log.Error().Str("path", sub.URL.Path).Str("namespace", namespace).Interface("panic", p).Msg("A per-namespace answer panicked")
			rec.drop()
			answer, inTime = PerNamespaceAnswer{Namespace: namespace, Status: http.StatusInternalServerError, Body: apiErrorJSON(ErrCodeInternalError, "internal error")}, true
		}
	}()
	mux.ServeHTTP(rec, sub)
	if sub.Context().Err() != nil {
		rec.drop()
		return PerNamespaceAnswer{}, false
	}
	answer = PerNamespaceAnswer{Namespace: namespace, Status: rec.status, RetryAfter: rec.header.Get("Retry-After")}
	body := rec.body.Bytes()
	switch {
	case rec.tooLarge:
		rec.drop()
		answer.Status = http.StatusRequestEntityTooLarge
		answer.Body = apiErrorJSON(ErrCodeAnswerTooLarge, "the answer is too large to send with other namespaces'; ask for this namespace alone")
	case json.Valid(body):
		answer.Body = body
	default:
		answer.Body, _ = json.Marshal(string(body))
	}
	return answer, true
}

// apiErrorJSON is the JSON of an API error, as writeError writes it.
func apiErrorJSON(code, message string) json.RawMessage {
	b, _ := json.Marshal(map[string]string{"error": code, "message": message})
	return b
}

// errAnswerTooLarge ends a write past maxPerNamespaceAnswer, or past what
// the request has room for.
var errAnswerTooLarge = errors.New("answer too large")

// answerRecorder keeps one namespace's answer, up to maxPerNamespaceAnswer
// and the room run has.
type answerRecorder struct {
	mu       sync.Mutex
	header   http.Header
	status   int
	wrote    bool
	body     bytes.Buffer
	taken    int64
	tooLarge bool
	run      *perNamespaceRun
}

func (a *answerRecorder) Header() http.Header { return a.header }

func (a *answerRecorder) WriteHeader(status int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.wrote {
		a.status, a.wrote = status, true
	}
}

func (a *answerRecorder) Write(p []byte) (int, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.wrote = true
	if a.tooLarge || a.body.Len()+len(p) > maxPerNamespaceAnswer || !a.run.take(int64(len(p))) {
		a.tooLarge = true
		return 0, errAnswerTooLarge
	}
	a.taken += int64(len(p))
	return a.body.Write(p)
}

// drop lets go of the answer, and of the room it took.
func (a *answerRecorder) drop() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.run.give(a.taken)
	a.taken = 0
	a.body = bytes.Buffer{}
}
