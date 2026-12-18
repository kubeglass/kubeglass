// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

type userKey struct{}

// perNamespaceMux has a few routes a per-namespace request may ask for,
// and one it may not, each answering as the user in the request's context.
func perNamespaceMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/problems", func(w http.ResponseWriter, r *http.Request) {
		ns := r.URL.Query().Get("namespace")
		switch ns {
		case "kube-system":
			writeError(w, r, http.StatusForbidden, ErrCodeForbidden, "pods is forbidden")
		case "boom":
			panic("boom")
		default:
			writeJSON(w, http.StatusOK, map[string]any{"data": []string{ns + "/web"}, "user": r.Context().Value(userKey{})})
		}
	})
	mux.HandleFunc("GET /api/v1/namespaces/{namespace}/pods", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, Response{Data: []string{r.PathValue("namespace") + "-pod"}})
	})
	mux.HandleFunc("GET /api/v1/namespaces/{namespace}/pods/{pod}/log", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("a log line\n"))
	})
	mux.HandleFunc("GET /api/v1/events", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(strings.Repeat("x", maxPerNamespaceAnswer+1)))
	})
	mux.HandleFunc("GET /api/v1/objects/{group}/{version}/{resource}", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, Response{Data: []string{r.URL.Query().Get("namespace")}})
	})
	// 4 MiB of JSON for each namespace.
	mux.HandleFunc("GET /api/v1/namespaces/{namespace}/configmaps", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`"` + strings.Repeat("x", 4<<20-2) + `"`))
	})
	mux.HandleFunc(PerNamespacePattern, perNamespace(mux, nil))
	return mux
}

func askPerNamespace(t *testing.T, path, namespaces string) (int, []PerNamespaceAnswer) {
	t.Helper()
	code, answers, _ := askPerNamespaceOf(t, perNamespaceMux(), path, namespaces)
	return code, answers
}

// askPerNamespaceOf asks handler, with the size of the answer.
func askPerNamespaceOf(t *testing.T, handler http.Handler, path, namespaces string) (int, []PerNamespaceAnswer, int) {
	t.Helper()
	q := url.Values{"path": {path}, "namespaces": {namespaces}}
	req := httptest.NewRequest(http.MethodGet, "/api/v1/per-namespace?"+q.Encode(), nil)
	req = req.WithContext(context.WithValue(req.Context(), userKey{}, "alice"))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	var out struct {
		Data []PerNamespaceAnswer `json:"data"`
	}
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("answer %.200s: %v", rec.Body.String(), err)
		}
	}
	return rec.Code, out.Data, rec.Body.Len()
}

// A user limited to 50 namespaces had the Overview send one request per
// namespace for each list, about 1,000 a minute. One request answers for
// each namespace, in their order, as the user, a refusal and a failure
// for theirs only.
func TestPerNamespace_AnswersEachNamespaceAsTheUser(t *testing.T) {
	t.Parallel()
	code, answers := askPerNamespace(t, "/api/v1/problems?namespace={namespace}", "shop,kube-system,boom,blog")
	if code != http.StatusOK || len(answers) != 4 {
		t.Fatalf("code %d, %d answers", code, len(answers))
	}
	want := []struct {
		ns     string
		status int
		body   string
	}{
		{"shop", 200, `{"data":["shop/web"],"user":"alice"}`},
		{"kube-system", 403, `"error":"forbidden"`},
		{"boom", 500, `"error":"internal_error"`},
		{"blog", 200, `{"data":["blog/web"],"user":"alice"}`},
	}
	for i, w := range want {
		a := answers[i]
		if a.Namespace != w.ns || a.Status != w.status || !strings.Contains(string(a.Body), w.body) {
			t.Errorf("answer %d = %s %d %s, want %s %d with %s", i, a.Namespace, a.Status, a.Body, w.ns, w.status, w.body)
		}
	}
	_, pods := askPerNamespace(t, "/api/v1/namespaces/{namespace}/pods", "a,b")
	if len(pods) != 2 || string(pods[1].Body) != `{"data":["b-pod"]}` {
		t.Errorf("pods = %+v", pods)
	}
}

// Only the lists the web app asks for per namespace: not a pod's log or
// file transfers, which can be large, nor the route itself.
func TestPerNamespace_RefusesOtherRoutes(t *testing.T) {
	t.Parallel()
	for _, path := range []string{
		"/api/v1/namespaces/{namespace}/pods/web/log",
		"/api/v1/per-namespace?path=x&namespaces={namespace}",
		"/healthz?ns={namespace}",
		"https://evil.example/api/v1/problems?namespace={namespace}",
		"/api/v1/problems",
	} {
		if code, _ := askPerNamespace(t, path, "shop"); code != http.StatusBadRequest {
			t.Errorf("%s answered %d, want 400", path, code)
		}
	}
	if code, _ := askPerNamespace(t, "/api/v1/problems?namespace={namespace}", "Not_A_Namespace"); code != http.StatusBadRequest {
		t.Errorf("a bad namespace answered %d, want 400", code)
	}
	many := make([]string, maxAllowedNamespaces+1)
	for i := range many {
		many[i] = fmt.Sprintf("ns-%d", i)
	}
	if code, _ := askPerNamespace(t, "/api/v1/problems?namespace={namespace}", strings.Join(many, ",")); code != http.StatusBadRequest {
		t.Errorf("%d namespaces answered %d, want 400", len(many), code)
	}
}

// One namespace's answer past maxPerNamespaceAnswer is that namespace's
// 413, which the browser asks for alone.
func TestPerNamespace_SaysAnAnswerIsTooLarge(t *testing.T) {
	t.Parallel()
	_, answers := askPerNamespace(t, "/api/v1/events?namespace={namespace}", "shop")
	if len(answers) != 1 || answers[0].Status != http.StatusRequestEntityTooLarge || !strings.Contains(string(answers[0].Body), ErrCodeAnswerTooLarge) {
		t.Errorf("answers = %+v", answers)
	}
}

func TestPerNamespaceRoute(t *testing.T) {
	t.Parallel()
	for pattern, want := range map[string]bool{
		"GET /api/v1/problems":                             true,
		"GET /api/v1/objects/{group}/{version}/{resource}": true,
		"GET /api/v1/namespaces/{namespace}/deployments":   true,
		"GET /api/v1/namespaces/{namespace}/pods/{pod}":    false,
		"POST /api/v1/namespaces/{namespace}/pods":         false,
		"GET /api/v1/namespaces/{namespace}/":              false,
		"":                                                 false,
	} {
		if got := perNamespaceRoute(pattern); got != want {
			t.Errorf("perNamespaceRoute(%q) = %t, want %t", pattern, got, want)
		}
	}
}

// Through the real routes: each namespace's list of a kind, with its
// summaries, as its own request would answer.
func TestPerNamespace_ListsEachNamespaceThroughTheAPI(t *testing.T) {
	_, router := testAPIRouter(t, objectsFixtures()...)
	q := url.Values{"path": {"/api/v1/objects/_core/v1/pods?namespace={namespace}"}, "namespaces": {"shop,blog"}}
	rec := apiGet(t, router, "/api/v1/per-namespace?"+q.Encode())
	if rec.Code != http.StatusOK {
		t.Fatalf("status %d: %s", rec.Code, rec.Body)
	}
	var out struct {
		Data []PerNamespaceAnswer `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Data) != 2 || out.Data[0].Namespace != "shop" || out.Data[0].Status != http.StatusOK || out.Data[1].Status != http.StatusOK {
		t.Fatalf("answers = %+v", out.Data)
	}
	// A kind in no namespace would be the same whole list for each.
	nodes := url.Values{"path": {"/api/v1/objects/_core/v1/nodes?namespace={namespace}"}, "namespaces": {"shop,blog"}}
	if rec := apiGet(t, router, "/api/v1/per-namespace?"+nodes.Encode()); rec.Code != http.StatusBadRequest {
		t.Errorf("nodes per namespace answered %d, want 400", rec.Code)
	}
	shop, blog := decodeObjects(t, out.Data[0].Body), decodeObjects(t, out.Data[1].Body)
	if len(shop.Data) != 1 || shop.Summaries["pod-web-1"].Problem != "CrashLoop" || len(blog.Data) != 0 {
		t.Errorf("shop has %d pods (%+v), blog %d; want web-1 crash-looping in shop only", len(shop.Data), shop.Summaries, len(blog.Data))
	}
}

// The namespace goes only where it names the namespace: in the path after
// /namespaces/, or as the whole value of namespace=. Anywhere else each
// "namespace" ran the cluster-wide list, 100 times in one request.
func TestPerNamespace_TakesTheNamespaceOnlyWhereItGoes(t *testing.T) {
	t.Parallel()
	for _, path := range []string{
		"/api/v1/problems?x={namespace}",
		"/api/v1/objects/_core/v1/pods?x={namespace}",
		"/api/v1/objects/_core/v1/pods?namespace=shop&x={namespace}",
		"/api/v1/namespaces/default/pods?namespace={namespace}",
		"/api/v1/problems?namespace={namespace}&x={namespace}",
		"/api/v1/problems?namespace={namespace}x",
		"/api/v1/namespaces/{namespace}x/pods",
		"/api/v1/namespaces/x{namespace}/pods",
		// What is checked is what runs: escaped, the placeholder is one more.
		"/api/v1/problems?namespace=%7Bnamespace%7D&labelSelector={namespace}",
		"/api/v1/namespaces/{namespace}/pods?labelSelector=%7Bnamespace%7D",
		"/api/v1/problems?namespace=%7Bnamespace%7D",
		"/api/v1/namespaces/%7Bnamespace%7D/pods?x={namespace}",
		"/api/v1/problems?%7Bnamespace%7D=1&namespace={namespace}",
		// A dot segment or an escaped slash routes to another list than it names.
		"/api/v1/objects/_core/v1/../v1/nodes?namespace={namespace}",
		"/api/v1/namespaces/{namespace}/../pods",
		"/api/v1/namespaces/{namespace}/pods%2Fweb%2Flog",
		"/api/v1//problems?namespace={namespace}",
	} {
		if code, _ := askPerNamespace(t, path, "shop"); code != http.StatusBadRequest {
			t.Errorf("%s answered %d, want 400", path, code)
		}
	}
	for _, path := range []string{"/api/v1/namespaces/{namespace}/pods", "/api/v1/problems?limit=5&namespace={namespace}", "/api/v1/problems?q=a%26b%3Dc&namespace={namespace}"} {
		if code, answers := askPerNamespace(t, path, "shop"); code != http.StatusOK || len(answers) != 1 || answers[0].Status != http.StatusOK || !strings.Contains(string(answers[0].Body), `"shop`) {
			t.Errorf("%s answered %d %+v, want the namespace's list", path, code, answers)
		}
	}
}

// A namespace named twice is asked for once.
func TestPerNamespace_AsksForEachNamespaceOnce(t *testing.T) {
	t.Parallel()
	_, answers := askPerNamespace(t, "/api/v1/namespaces/{namespace}/pods", strings.Repeat("shop,", 99)+"blog")
	if len(answers) != 2 || answers[0].Namespace != "shop" || answers[1].Namespace != "blog" {
		t.Errorf("answers = %+v, want shop and blog once each", answers)
	}
}

// 25 namespaces of 4 MiB were 100 MiB in one answer, held twice over. The
// answer keeps at most maxPerNamespaceTotal; the namespaces past it answer
// 413, and the browser asks for them alone.
func TestPerNamespace_CapsTheWholeAnswer(t *testing.T) {
	t.Parallel()
	namespaces := make([]string, 25)
	for i := range namespaces {
		namespaces[i] = fmt.Sprintf("ns-%02d", i)
	}
	code, answers, size := askPerNamespaceOf(t, perNamespaceMux(), "/api/v1/namespaces/{namespace}/configmaps", strings.Join(namespaces, ","))
	if code != http.StatusOK || len(answers) != 25 {
		t.Fatalf("code %d, %d answers", code, len(answers))
	}
	kept := 0
	for _, a := range answers {
		switch a.Status {
		case http.StatusOK:
			kept++
		case http.StatusRequestEntityTooLarge:
			if !strings.Contains(string(a.Body), ErrCodeAnswerTooLarge) {
				t.Errorf("%s: %s", a.Namespace, a.Body)
			}
		default:
			t.Errorf("%s answered %d", a.Namespace, a.Status)
		}
	}
	if kept == 0 || kept*4<<20 > maxPerNamespaceTotal || size > maxPerNamespaceTotal+64<<10 {
		t.Errorf("kept %d namespaces in %d bytes, want at most %d bytes", kept, size, maxPerNamespaceTotal)
	}
}

// A request for several namespaces costs one request of the client's rate
// limit for each: past what the limit lets through within a wait, a
// namespace answers 429 with how long to wait, and within it the
// namespaces go at the limit's pace.
func TestPerNamespace_CountsEachNamespaceAgainstTheRateLimit(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	slow := middleware.RateLimiter(0.1, 1, done, nil)(perNamespaceMux())
	_, answers, _ := askPerNamespaceOf(t, slow, "/api/v1/namespaces/{namespace}/pods", "a,b")
	if len(answers) != 2 || answers[0].Status != http.StatusOK || answers[1].Status != http.StatusTooManyRequests || answers[1].RetryAfter != "10" {
		t.Errorf("answers = %+v, want a's list and b refused for 10 s", answers)
	}
	// The rest of a request past what the bucket holds is refused at once,
	// with one Retry-After, so they come back together.
	tight := middleware.RateLimiter(20, 1, done, nil)(perNamespaceMux())
	start := time.Now()
	_, answers, _ = askPerNamespaceOf(t, tight, "/api/v1/namespaces/{namespace}/pods", "a,b,c,d")
	if took := time.Since(start); took > 100*time.Millisecond {
		t.Errorf("4 namespaces at 20 a second took %s, want the refusals at once", took)
	}
	if len(answers) != 4 || answers[0].Status != http.StatusOK {
		t.Fatalf("answers = %+v, want a's list first", answers)
	}
	for _, a := range answers[1:] {
		if a.Status != http.StatusTooManyRequests || a.RetryAfter != "1" {
			t.Errorf("%s answered %d after %q, want 429 after 1 s", a.Namespace, a.Status, a.RetryAfter)
		}
	}
	roomy := middleware.RateLimiter(20, 10, done, nil)(perNamespaceMux())
	_, answers, _ = askPerNamespaceOf(t, roomy, "/api/v1/namespaces/{namespace}/pods", "a,b,c,d")
	for _, a := range answers {
		if a.Status != http.StatusOK {
			t.Errorf("within the burst, %s answered %d", a.Namespace, a.Status)
		}
	}
}

// While the client's other requests kept its bucket low, each namespace
// waited about 1.8 s for a token before it was refused: a request for 100
// namespaces held its connection until its deadline, 28 s, for one list
// and 99 refusals. It answers at once: what the bucket held, and the rest
// refused with when to ask again.
func TestPerNamespace_AnswersAtOnceWhenTheRateLimitIsBusy(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})
	defer close(done)
	limited := middleware.RateLimiter(100, 200, done, nil)(perNamespaceMux())
	plain := func() int {
		rec := httptest.NewRecorder()
		limited.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/x/pods", nil))
		return rec.Code
	}
	for plain() == http.StatusOK {
	}
	// Other requests at about the limit's rate keep the bucket near empty.
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		tick := time.NewTicker(10 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				plain()
			}
		}
	})
	defer func() { close(stop); wg.Wait() }()
	names := make([]string, 100)
	for i := range names {
		names[i] = fmt.Sprintf("ns-%d", i)
	}
	// The server's route deadline; answerAll answers 3 s before it.
	timed := http.TimeoutHandler(limited, answerMargin+5*time.Second, `{"error":"request_timeout"}`)
	// As the web app does, the request itself is asked again until the
	// limit lets it in.
	var (
		code    int
		answers []PerNamespaceAnswer
		took    time.Duration
	)
	for range 200 {
		start := time.Now()
		code, answers, _ = askPerNamespaceOf(t, timed, "/api/v1/namespaces/{namespace}/pods", strings.Join(names, ","))
		took = time.Since(start)
		if code != http.StatusTooManyRequests {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if code != http.StatusOK || len(answers) != 100 {
		t.Fatalf("code %d, %d answers, want 100", code, len(answers))
	}
	refused := 0
	for _, a := range answers {
		if a.Status == http.StatusTooManyRequests && a.RetryAfter != "" {
			refused++
		}
	}
	if took > time.Second || refused < 90 {
		t.Errorf("took %s with %d refused after a Retry-After, want the answer within a second and the namespaces past the bucket refused", took, refused)
	}
}

// One namespace that didn't answer in time took every namespace's answer
// with it: the request's own deadline answered 503. The namespaces that
// finished answer by then; the one still running answers 504.
func TestPerNamespace_AnswersWhatFinishedByItsDeadline(t *testing.T) {
	t.Parallel()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/namespaces/{namespace}/pods", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("namespace") == "slow" {
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Second):
			}
			return
		}
		writeJSON(w, http.StatusOK, Response{Data: []string{r.PathValue("namespace")}})
	})
	mux.HandleFunc(PerNamespacePattern, perNamespace(mux, nil))
	// As the server bounds the API's requests; the route answers answerMargin before.
	timed := http.TimeoutHandler(mux, answerMargin+time.Second, `{"error":"request_timeout"}`)
	start := time.Now()
	code, answers, _ := askPerNamespaceOf(t, timed, "/api/v1/namespaces/{namespace}/pods", "a,slow,b")
	if code != http.StatusOK || len(answers) != 3 {
		t.Fatalf("code %d, answers %+v, want each namespace's", code, answers)
	}
	if answers[0].Status != http.StatusOK || answers[1].Status != http.StatusGatewayTimeout || answers[2].Status != http.StatusOK {
		t.Errorf("answers = %+v, want a and b, and slow's 504", answers)
	}
	if took := time.Since(start); took > answerMargin {
		t.Errorf("took %s, want the answer before the request's deadline", took)
	}
}

// A list that gives up as the deadline passes returns what it made of being
// cut off. On CI that was written as slow's 200 with no body, as it came
// before end's 504. An answer that comes after the request's context ended
// is left to end, and the room it took is given back.
func TestPerNamespace_AnAnswerAfterTheDeadlineIsLeftTo504(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/namespaces/{namespace}/pods", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("namespace") == "slow" {
			_, _ = w.Write([]byte("partial"))
			cancel()
			return
		}
		writeJSON(w, http.StatusOK, Response{Data: []string{r.PathValue("namespace")}})
	})
	rec := httptest.NewRecorder()
	run := newPerNamespaceRun(rec, []string{"a", "slow"})
	requests := []*http.Request{
		httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/a/pods", nil),
		httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/slow/pods", nil).WithContext(ctx),
	}
	// The run's own context stays live, so answerAll waits for both.
	run.answerAll(context.Background(), mux, requests)
	run.end()
	var out struct {
		Data []PerNamespaceAnswer `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("answer %.200s: %v", rec.Body.String(), err)
	}
	if len(out.Data) != 2 || out.Data[0].Status != http.StatusOK || out.Data[1].Status != http.StatusGatewayTimeout {
		t.Fatalf("answers = %+v, want a's 200 and slow's 504", out.Data)
	}
	if !strings.Contains(string(out.Data[1].Body), ErrCodeTimeout) {
		t.Errorf("slow's body = %s, want the %s error", out.Data[1].Body, ErrCodeTimeout)
	}
	alone := httptest.NewRecorder()
	writeJSON(alone, http.StatusOK, Response{Data: []string{"a"}})
	if want := int64(maxPerNamespaceTotal - alone.Body.Len()); run.left != want {
		t.Errorf("room left = %d, want %d: slow's bytes given back", run.left, want)
	}
}
