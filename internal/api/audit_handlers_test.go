// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/audit"
)

func TestAuditEventsSearch(t *testing.T) {
	t.Parallel()
	ring := audit.NewRing(10)
	ring.Push(audit.Event{UserID: "alice@example.com", Action: audit.ActionScale, Resource: "deployments", Name: "web", Namespace: "shop", Result: "success"})
	ring.Push(audit.Event{UserID: "bob@example.com", Action: audit.ActionDelete, Resource: "pods", Name: "web-1", Namespace: "shop", Result: "success"})
	ring.Push(audit.Event{UserID: "carol@example.com", Action: audit.ActionDelete, Resource: "pods", Name: "alice-debug", Namespace: "dev", Result: "denied"})
	ring.Push(audit.Event{UserID: "dave@example.com", ActAsUser: "auditor", Action: audit.ActionCreate, Resource: "secrets", Name: "acted", Namespace: "ops", Result: "success"})
	mux := http.NewServeMux()
	NewAuditHandler(ring).RegisterRoutes(mux)

	names := func(query string) []string {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/audit/events?"+query, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: status %d", query, rec.Code)
		}
		var res auditEventsResponse
		_ = json.Unmarshal(rec.Body.Bytes(), &res)
		out := make([]string, len(res.Events))
		for i, e := range res.Events {
			out[i] = e.Name
		}
		return out
	}
	for _, tc := range []struct {
		query string
		want  string
	}{
		// The search box matches a user or a resource's name.
		{"q=alice", "web alice-debug"},
		{"q=pods", "web-1 alice-debug"},
		{"q=PODS+shop", "web-1"},
		{"q=delete+dev", "alice-debug"},
		{"q=nobody", ""},
		// And the identity a change was made as, with Act As.
		{"q=auditor", "acted"},
		// Separate filters must all match.
		{"user=alice&resource=pods", ""},
		{"user=bob&resource=pods", "web-1"},
		{"q=pods&result=denied", "alice-debug"},
	} {
		got := names(tc.query)
		if s := strings.Join(got, " "); s != tc.want {
			t.Errorf("%s = %q, want %q", tc.query, s, tc.want)
		}
	}
}

// listAudit asks the handler for the audit events with query.
func listAudit(t *testing.T, mux http.Handler, query string) auditEventsResponse {
	t.Helper()
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/audit/events?"+query, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("%s: status %d: %s", query, rec.Code, rec.Body.String())
	}
	var res auditEventsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	return res
}

// The filters look through every event the ring keeps, not only the newest
// limit of them: the delete someone looks for after an incident is found
// under 300 newer changes. Total counts what matched, so the page can say
// how many there are, and before pages back through them.
func TestAuditEventsFilterTheWholeLog(t *testing.T) {
	t.Parallel()
	ring := audit.NewRing(audit.DefaultRingSize)
	ring.Push(audit.Event{UserID: "alice", Action: audit.ActionDelete, Resource: "deployments", Name: "payments", Namespace: "shop", Result: "success"})
	for i := range 300 {
		ring.Push(audit.Event{UserID: "bob", Action: audit.ActionScale, Resource: "deployments", Name: fmt.Sprintf("web-%d", i), Namespace: "shop", Result: "success"})
	}
	mux := http.NewServeMux()
	NewAuditHandler(ring).RegisterRoutes(mux)

	for _, q := range []string{"q=alice", "action=delete", "user=alice", "q=payments"} {
		got := listAudit(t, mux, "limit=200&"+q)
		if len(got.Events) != 1 || got.Events[0].Name != "payments" || got.Total != 1 {
			t.Errorf("%s: %d events of %d, want the delete of payments", q, len(got.Events), got.Total)
		}
	}

	newest := listAudit(t, mux, "limit=200")
	if len(newest.Events) != 200 || newest.Total != 301 || newest.Events[199].Name != "web-299" {
		t.Fatalf("newest: %d events of %d, want the newest 200 of 301", len(newest.Events), newest.Total)
	}
	older := listAudit(t, mux, fmt.Sprintf("limit=200&before=%d", newest.Events[0].Seq))
	if len(older.Events) != 101 || older.Total != 101 || older.Events[0].Name != "payments" || older.Events[100].Name != "web-99" {
		t.Errorf("before the newest 200: %d events of %d, want the 101 older ones", len(older.Events), older.Total)
	}
	if got := listAudit(t, mux, fmt.Sprintf("limit=50&q=bob&before=%d", newest.Events[0].Seq)); len(got.Events) != 50 || got.Total != 100 || got.Events[49].Name != "web-99" {
		t.Errorf("bob's before the newest 200: %d events of %d, want the newest 50 of 100", len(got.Events), got.Total)
	}
}

// One log holds every cluster's changes. context keeps one cluster's, and
// the changes to KubeGlass itself, which are on no cluster; it looks
// through the whole log too.
func TestAuditEventsOfOneCluster(t *testing.T) {
	t.Parallel()
	ring := audit.NewRing(audit.DefaultRingSize)
	for i := range 3 {
		ring.Push(audit.Event{UserID: "jane", Action: audit.ActionDelete, Resource: "pods", Name: fmt.Sprintf("prod-%d", i), Namespace: "shop", Context: "prod", Result: "success"})
	}
	ring.Push(audit.Event{UserID: "jane", Action: audit.ActionCreate, Resource: "settings", Result: "success"})
	for i := range 300 {
		ring.Push(audit.Event{UserID: "jane", Action: audit.ActionDelete, Resource: "pods", Name: fmt.Sprintf("staging-%d", i), Namespace: "shop", Context: "staging", Result: "success"})
	}
	mux := http.NewServeMux()
	NewAuditHandler(ring).RegisterRoutes(mux)

	got := listAudit(t, mux, "limit=200&context=prod")
	names := make([]string, len(got.Events))
	for i, e := range got.Events {
		names[i] = e.Name + "@" + e.Context
	}
	if s := strings.Join(names, " "); s != "prod-0@prod prod-1@prod prod-2@prod @" || got.Total != 4 {
		t.Errorf("context=prod: %d events of %d, the newest %q; want prod's three deletes and the settings change", len(names), got.Total, names[max(0, len(names)-3):])
	}
	if got := listAudit(t, mux, "limit=200&context=staging"); got.Total != 301 {
		t.Errorf("context=staging: total %d, want 301", got.Total)
	}
	if got := listAudit(t, mux, "limit=200"); got.Total != 304 {
		t.Errorf("every cluster: total %d, want 304", got.Total)
	}
}

// The answer says when the log started, the same for every answer from one
// run of KubeGlass: a page that comes back to a log that started again,
// and grew past where it was, tells the two apart by it.
func TestAuditEventsSayWhenTheLogStarted(t *testing.T) {
	t.Parallel()
	logStart := func(ring *audit.Ring) string {
		t.Helper()
		mux := http.NewServeMux()
		NewAuditHandler(ring).RegisterRoutes(mux)
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/audit/events", nil))
		var res struct {
			LogStart string `json:"logStart"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		return res.LogStart
	}
	ring := audit.NewRing(10)
	first := logStart(ring)
	ring.Push(audit.Event{UserID: "alice", Action: audit.ActionScale, Result: "success"})
	if first == "" || logStart(ring) != first {
		t.Errorf("logStart %q, then %q; want one time, the same", first, logStart(ring))
	}
	time.Sleep(time.Millisecond)
	if again := logStart(audit.NewRing(10)); again == first || again == "" {
		t.Errorf("a new log's logStart %q, the old one's %q; want them apart", again, first)
	}
}
