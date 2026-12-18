// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// promServer answers as Prometheus does: a parse error is 400 bad_data,
// an evaluation error 422 execution, and vector(1) a result. fail makes
// every answer a 502, as a proxy in front of a Prometheus that is down.
func promServer(t *testing.T, fail *atomic.Bool) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		q := r.Form.Get("query")
		w.Header().Set("Content-Type", "application/json")
		switch {
		case fail != nil && fail.Load():
			w.WriteHeader(http.StatusBadGateway)
		case strings.HasPrefix(q, "sumx"):
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"status":"error","errorType":"bad_data","error":"1:5: parse error: unexpected \"(\""}`)
		case strings.Contains(q, "on("):
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = io.WriteString(w, `{"status":"error","errorType":"execution","error":"many-to-many matching not allowed"}`)
		case strings.HasPrefix(q, "heavy"):
			// Prometheus's own query timeout.
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"status":"error","errorType":"timeout","error":"query timed out in expression evaluation"}`)
		case q == "slow":
			time.Sleep(300 * time.Millisecond)
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
		case q == "html":
			w.Header().Set("Content-Type", "text/html")
			_, _ = io.WriteString(w, `<html>sign in</html>`)
		case r.URL.Path == "/api/v1/query_range":
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"matrix","result":[]}}`)
		default:
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{},"value":[1,"1"]}]}}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func newTestProm(t *testing.T, url string) *PrometheusClient {
	t.Helper()
	pc, err := NewPrometheusClient(t.Context(), url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pc.Close)
	return pc
}

// A query Prometheus refuses is the query's fault: five typos in a row
// don't stop the next query, nor the charts that share the client.
func TestPrometheusBreaker_QueryErrorsDontOpenIt(t *testing.T) {
	t.Parallel()
	pc := newTestProm(t, promServer(t, nil).URL)
	ctx := t.Context()

	for i := range 5 {
		if _, err := pc.QueryInstant(ctx, "sumx(rate(x[5m]))"); err == nil {
			t.Fatalf("query %d: want the parse error", i)
		}
		if _, err := pc.QueryRange(ctx, "a * on(b) c", time.Now().Add(-time.Hour), time.Now(), time.Minute); err == nil {
			t.Fatalf("range query %d: want the execution error", i)
		}
	}
	if state := pc.CircuitBreakerState(); state != "closed" {
		t.Errorf("after ten refused queries the breaker is %s, want closed", state)
	}
	if _, err := pc.QueryInstant(ctx, "vector(1)"); err != nil {
		t.Errorf("a good query after them: %v", err)
	}
}

// A query its caller gave up on, as a page left mid-load, says nothing of
// Prometheus.
func TestPrometheusBreaker_CanceledQueriesDontOpenIt(t *testing.T) {
	t.Parallel()
	pc := newTestProm(t, promServer(t, nil).URL)

	for range 5 {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if _, err := pc.QueryRange(ctx, "up", time.Now().Add(-time.Hour), time.Now(), time.Minute); err == nil {
			t.Fatal("want the cancellation")
		}
	}
	if state := pc.CircuitBreakerState(); state != "closed" {
		t.Errorf("after five canceled queries the breaker is %s, want closed", state)
	}
}

func TestPrometheusBreaker_OutagesStillOpenIt(t *testing.T) {
	t.Parallel()
	var fail atomic.Bool
	fail.Store(true)
	pc := newTestProm(t, promServer(t, &fail).URL)

	for range 5 {
		_, _ = pc.QueryInstant(t.Context(), "up")
	}
	if state := pc.CircuitBreakerState(); state != "open" {
		t.Errorf("after five 502s the breaker is %s, want open", state)
	}
}

// Prometheus giving up on a query (503 with its error body) is an answer,
// and so is a body that isn't its JSON; a user's query that runs past
// KubeGlass's deadline says nothing either way. Five heavy Metrics
// Explorer queries stopped every Prometheus chart for 30 seconds.
func TestPrometheusBreaker_AnswersAndUsersQueriesDontOpenIt(t *testing.T) {
	t.Parallel()
	pc := newTestProm(t, promServer(t, nil).URL)
	for range 5 {
		if _, err := pc.QueryInstant(t.Context(), "heavy(up)"); err == nil {
			t.Fatal("want Prometheus's timeout")
		}
		if _, err := pc.QueryInstant(t.Context(), "html"); err == nil {
			t.Fatal("want the bad response")
		}
		ctx, cancel := context.WithTimeout(UserQuery(t.Context()), 50*time.Millisecond)
		_, err := pc.QueryInstant(ctx, "slow")
		cancel()
		if err == nil {
			t.Fatal("want the deadline")
		}
	}
	if state := pc.CircuitBreakerState(); state != "closed" {
		t.Errorf("the breaker is %s, want closed", state)
	}
}

// KubeGlass's own query that gets no answer in time, and no connection at
// all, are Prometheus not being there.
func TestPrometheusBreaker_NoAnswerOpensIt(t *testing.T) {
	t.Parallel()
	pc := newTestProm(t, promServer(t, nil).URL)
	for range 5 {
		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		_, _ = pc.QueryInstant(ctx, "slow")
		cancel()
	}
	if state := pc.CircuitBreakerState(); state != "open" {
		t.Errorf("after five queries with no answer in time the breaker is %s, want open", state)
	}

	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	refused := newTestProm(t, closed.URL)
	for range 5 {
		_, _ = refused.QueryInstant(t.Context(), "up")
	}
	if state := refused.CircuitBreakerState(); state != "open" {
		t.Errorf("after five refused connections the breaker is %s, want open", state)
	}
}
