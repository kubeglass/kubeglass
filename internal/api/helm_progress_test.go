// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
	chartv2 "helm.sh/helm/v4/pkg/chart/v2"
	rcommon "helm.sh/helm/v4/pkg/release/common"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

func asUser(r *http.Request, user string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), middleware.ContextKeyUserID, user))
}

// countingHandler counts the records the server's log would keep.
type countingHandler struct {
	level slog.Level
	n     *int
}

func (c countingHandler) Enabled(_ context.Context, l slog.Level) bool { return l >= c.level }
func (c countingHandler) Handle(context.Context, slog.Record) error    { *c.n++; return nil }
func (c countingHandler) WithAttrs([]slog.Attr) slog.Handler           { return c }
func (c countingHandler) WithGroup(string) slog.Handler                { return c }

func TestHelmProgressFromHelmsLog(t *testing.T) {
	t.Parallel()
	ops := newHelmOperations()
	req := asUser(httptest.NewRequest(http.MethodPost, "/", nil), "alice")
	op, err := ops.start(req, "op-12345678", "install", "shop", "web")
	if err != nil {
		t.Fatalf("no operation for a valid id: %v", err)
	}

	kept := 0
	log := slog.New(op.handler(countingHandler{level: slog.LevelInfo, n: &kept})).With("component", "kube")
	op.step("chart")
	log.Debug("creating resource(s)", "resources", 3)
	log.Debug("waiting for resources", "count", 3, "timeout", 5*time.Minute)
	for range 3 { // the status watcher repeats itself
		log.Debug("waiting for resource", "namespace", "shop", "name", "web", "kind", "Deployment", "expectedStatus", "Current", "actualStatus", "InProgress")
	}
	log.Debug("something Helm says that isn't a step")
	log.Debug("all resources achieved desired status", "desiredStatus", "Current", "resourceCount", 3)
	log.Warn("a warning the server log keeps")
	op.finish(nil)

	got, ok := ops.get(req, "op-12345678")
	if !ok || !got.Done || got.Error != "" || got.Action != "install" || got.Name != "web" {
		t.Fatalf("operation = %+v", got)
	}
	want := []HelmProgressEvent{
		{Step: "chart"},
		{Step: "create", Count: 3},
		{Step: "wait", Count: 3},
		{Step: "waiting", Kind: "Deployment", Name: "web", Namespace: "shop", Status: "InProgress"},
		{Step: "ready"},
	}
	if len(got.Events) != len(want) {
		t.Fatalf("events = %+v", got.Events)
	}
	for i, ev := range got.Events {
		if ev.Time.IsZero() {
			t.Errorf("event %d has no time", i)
		}
		ev.Time = time.Time{}
		if ev != want[i] {
			t.Errorf("event %d = %+v, want %+v", i, ev, want[i])
		}
	}
	if kept != 1 {
		t.Errorf("the server log got %d records, want only the warning", kept)
	}

	if _, ok := ops.get(asUser(req, "mallory"), "op-12345678"); ok {
		t.Error("another user read the operation")
	}
}

func TestHelmOperationIDsAndPruning(t *testing.T) {
	t.Parallel()
	ops := newHelmOperations()
	req := httptest.NewRequest(http.MethodPost, "/", nil)
	// Without a valid ID, the operation gets one.
	for _, id := range []string{"", "short", "has spaces in it", "../../etc/passwd"} {
		op, err := ops.start(req, id, "upgrade", "ns", "rel")
		if err != nil || op.op.ID == id || !helmOperationIDRegex.MatchString(op.op.ID) {
			t.Errorf("id %q: %+v, %v", id, op, err)
		}
	}
	// A nil operation is safe to use.
	var none *helmOp
	none.step("chart")
	none.finish(errors.New("x"))

	old, _ := ops.start(req, "old-operation", "upgrade", "ns", "rel")
	old.finish(errors.New("timed out"))
	if _, err := ops.start(req, "old-operation", "upgrade", "ns", "rel"); !errors.Is(err, errHelmOperationExists) {
		t.Errorf("an ID in use: %v", err)
	}
	ops.mu.Lock()
	old.op.finished = time.Now().Add(-helmOperationKeep - time.Minute)
	ops.mu.Unlock()
	if _, err := ops.start(req, "new-operation", "upgrade", "ns", "rel"); err != nil {
		t.Fatal(err)
	}
	if _, ok := ops.get(req, "old-operation"); ok {
		t.Error("an operation finished long ago is still kept")
	}
	if got, ok := ops.get(req, "new-operation"); !ok || got.Done {
		t.Errorf("new operation = %+v, %v", got, ok)
	}

	// Running operations are never dropped: past the limit, a new one is
	// refused until one ends, and then the oldest finished one makes room.
	// Many users fill it; each may run only so many.
	userReq := func(i int) *http.Request { return asUser(req, fmt.Sprintf("user-%03d", i/maxUserHelmOperations)) }
	for i := range maxHelmOperations + 10 {
		if _, err := ops.start(userReq(i), fmt.Sprintf("operation-%04d", i), "install", "ns", "rel"); err != nil {
			if !errors.Is(err, errTooManyHelmOperations) {
				t.Fatal(err)
			}
			break
		}
	}
	ops.mu.Lock()
	n := len(ops.ops)
	ops.mu.Unlock()
	if n != maxHelmOperations {
		t.Errorf("%d operations kept, want %d", n, maxHelmOperations)
	}
	if _, ok := ops.get(req, "new-operation"); !ok {
		t.Error("a running operation was dropped")
	}
	first := &helmOp{all: ops, op: ops.ops[helmOperationKey{"user-000", "operation-0000"}]}
	first.finish(nil)
	if _, err := ops.start(req, "after-one-ended", "install", "ns", "rel"); err != nil {
		t.Errorf("no room once one ended: %v", err)
	}
	if _, ok := ops.get(userReq(0), "operation-0000"); ok {
		t.Error("the finished operation wasn't the one dropped")
	}
}

// One user can't take every slot: past maxUserHelmOperations of theirs
// running, theirs are refused while others' still start.
func TestHelmOperationsPerUser(t *testing.T) {
	t.Parallel()
	ops := newHelmOperations()
	alice := asUser(httptest.NewRequest(http.MethodPost, "/", nil), "alice")
	bob := asUser(httptest.NewRequest(http.MethodPost, "/", nil), "bob")
	var started []*helmOp
	for i := range maxUserHelmOperations {
		op, err := ops.start(alice, fmt.Sprintf("alice-op-%02d", i), "install", "shop", "web")
		if err != nil {
			t.Fatalf("operation %d: %v", i, err)
		}
		started = append(started, op)
	}
	if _, err := ops.start(alice, "alice-op-more", "install", "shop", "web"); !errors.Is(err, errTooManyUserHelmOperations) {
		t.Errorf("alice's 17th: %v", err)
	}
	if _, err := ops.start(bob, "bob-op-0001", "install", "shop", "api"); err != nil {
		t.Errorf("bob locked out: %v", err)
	}
	started[0].finish(nil)
	if _, err := ops.start(alice, "alice-op-more", "install", "shop", "web"); err != nil {
		t.Errorf("alice once one ended: %v", err)
	}

	// IDs are each user's own: the same ID for two users is two
	// operations, and neither sees the other's.
	if _, err := ops.start(bob, "alice-op-01", "upgrade", "shop", "api"); err != nil {
		t.Errorf("bob can't use an ID alice uses: %v", err)
	}
	if got, ok := ops.get(bob, "alice-op-01"); !ok || got.Action != "upgrade" {
		t.Errorf("bob's alice-op-01 = %+v, %v", got, ok)
	}
	if got, _ := ops.get(alice, "alice-op-01"); got.Action != "install" {
		t.Errorf("alice's alice-op-01 = %+v", got)
	}
	if _, ok := ops.get(bob, "alice-op-02"); ok {
		t.Error("bob reads alice's operation")
	}
}

func TestHelmOperationRoute(t *testing.T) {
	t.Parallel()
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	r := http.NewServeMux()
	h.RegisterRoutes(r)

	op, _ := h.ops.start(httptest.NewRequest(http.MethodDelete, "/", nil), "abcdef12-3456", "uninstall", "shop", "web")
	op.step("chart")
	got := decodeData[HelmOperation](t, apiGet(t, r, "/api/v1/helm/operations/abcdef12-3456"))
	if got.ID != "abcdef12-3456" || got.Action != "uninstall" || len(got.Events) != 1 || got.Done {
		t.Errorf("operation = %+v", got)
	}
	if rec := apiGet(t, r, "/api/v1/helm/operations/unknown-operation"); rec.Code != http.StatusNotFound {
		t.Errorf("unknown operation: status %d", rec.Code)
	}
}

func TestHelmRunResultHasTheDryRunsRelease(t *testing.T) {
	t.Parallel()
	rel := &rv1.Release{
		Name: "web", Namespace: "shop", Version: 3,
		Info:     &rv1.Info{Status: rcommon.StatusPendingUpgrade, Notes: "Visit it", Description: "Dry run complete"},
		Chart:    &chartv2.Chart{Metadata: &chartv2.Metadata{Name: "podinfo", Version: "6.15.0", AppVersion: "6.15.0"}},
		Config:   map[string]any{"replicaCount": 2},
		Manifest: "---\n# Source: podinfo/templates/service.yaml\nkind: Service\n",
		Hooks:    []*rv1.Hook{{Path: "podinfo/templates/tests/jwt.yaml", Events: []rv1.HookEvent{rv1.HookTest}, Manifest: "kind: Pod\n"}},
	}
	out := helmRunResult("upgraded", rel, true)
	if out["manifest"] != rel.Manifest || out["notes"] != "Visit it" {
		t.Errorf("dry run result = %+v", out)
	}
	hooks, _ := out["hooks"].([]HelmHook)
	if len(hooks) != 1 || hooks[0].Events[0] != "test" || hooks[0].Manifest != "kind: Pod\n" {
		t.Errorf("hooks = %+v", hooks)
	}
	if got := out["release"].(HelmRelease); got.Chart != "podinfo-6.15.0" || got.Revision != "3" || got.Description != "Dry run complete" {
		t.Errorf("release = %+v", got)
	}
	if _, ok := helmRunResult("upgraded", rel, false)["manifest"]; ok {
		t.Error("a real upgrade answers with its manifest")
	}
}

// asyncRequest is a request that asks for its answer at once, as the web app does.
func asyncRequest(r *http.Request) *http.Request {
	r.Header.Set("Prefer", "respond-async")
	return r
}

// An operation asked for async answers 202 at once and runs on: the
// browser going away (a reload, a proxy that stopped waiting) doesn't stop
// it, its deadline is its own, and it keeps how it ended, as the request
// would have answered.
func TestHelmOperationsRunInTheBackground(t *testing.T) {
	t.Parallel()
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	reqCtx, cancelReq := context.WithCancel(context.Background())
	req := asyncRequest(httptest.NewRequest(http.MethodPut, "/", nil).WithContext(reqCtx))
	classify := func(err error) (string, int, string) { return classifySDKError(err, "upgrade", "web", "shop") }

	release := make(chan error)
	runCtx := make(chan context.Context, 1)
	op, _ := h.ops.start(req, "upgrade-12345678", "upgrade", "shop", "web")
	h.startInBackground(req, op, time.Hour, func(ctx context.Context) (any, error) {
		runCtx <- ctx
		if err := <-release; err != nil {
			return nil, err
		}
		return map[string]string{"status": "upgraded"}, nil
	}, classify)
	rec := httptest.NewRecorder()
	h.answerOperation(rec, req, op, http.StatusOK)
	if rec.Code != http.StatusAccepted || rec.Header().Get("Location") != "/api/v1/helm/operations/upgrade-12345678" {
		t.Fatalf("status %d, Location %q; want 202 and where to follow it", rec.Code, rec.Header().Get("Location"))
	}
	var accepted struct{ Data HelmOperation }
	if err := json.Unmarshal(rec.Body.Bytes(), &accepted); err != nil || accepted.Data.ID != "upgrade-12345678" || accepted.Data.Done {
		t.Fatalf("answer %s: %v", rec.Body, err)
	}

	ctx := <-runCtx
	cancelReq()
	if err := ctx.Err(); err != nil {
		t.Errorf("the browser going away stopped the upgrade: %v", err)
	}
	if dl, ok := ctx.Deadline(); !ok || time.Until(dl) < 59*time.Minute {
		t.Errorf("deadline = %v, %v", dl, ok)
	}
	release <- nil
	got := waitForOperation(t, h, req, "upgrade-12345678")
	if got.Error != "" || got.Result.(map[string]string)["status"] != "upgraded" {
		t.Errorf("operation = %+v", got)
	}

	// A failure keeps its code and status; a panic ends the operation too.
	for id, run := range map[string]helmRun{
		"failing-12345678":   func(context.Context) (any, error) { return nil, errors.New("timed out waiting for the condition") },
		"panicking-12345678": func(context.Context) (any, error) { panic("boom") },
	} {
		op, _ := h.ops.start(req, id, "upgrade", "shop", "web")
		h.startInBackground(req, op, time.Minute, run, classify)
		got := waitForOperation(t, h, req, id)
		if got.Error == "" || got.Status < 400 || got.Code == "" || got.Result != nil {
			t.Errorf("%s: operation = %+v", id, got)
		}
	}
	if got := waitForOperation(t, h, req, "failing-12345678"); got.Status != http.StatusGatewayTimeout {
		t.Errorf("a Helm timeout: status %d, want 504", got.Status)
	}
}

// A request that doesn't ask for async, an older tab or a script, is
// answered as before: with the operation's result or error once it ends
// in time, and 202 with where to follow it when it doesn't, where it
// used to get a 503.
func TestHelmOperationsAnswerAsBeforeWithoutAsync(t *testing.T) {
	t.Parallel()
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	classify := func(err error) (string, int, string) { return classifyRunError(err, "install", "web", "shop") }
	answer := func(id string, d time.Duration, run helmRun) *httptest.ResponseRecorder {
		ctx, cancel := context.WithTimeout(context.Background(), d)
		defer cancel()
		req := httptest.NewRequest(http.MethodPost, "/", nil).WithContext(ctx)
		op, _ := h.ops.start(req, id, "install", "shop", "web")
		h.startInBackground(req, op, time.Hour, run, classify)
		rec := httptest.NewRecorder()
		h.answerOperation(rec, req, op, http.StatusCreated)
		return rec
	}

	rec := answer("install-done-1", time.Minute, func(context.Context) (any, error) { return map[string]string{"status": "installed"}, nil })
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Body.String(), `"data":{"status":"installed"}`) {
		t.Errorf("done: %d %s", rec.Code, rec.Body)
	}
	rec = answer("install-fail-1", time.Minute, func(context.Context) (any, error) {
		return nil, &chartError{err: errors.New("only public addresses")}
	})
	var body struct{ Error, Message string }
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if rec.Code != http.StatusNotFound || body.Error != ErrCodeNotFound || body.Message != "could not get the chart: only public addresses" {
		t.Errorf("failed: %d %s", rec.Code, rec.Body)
	}

	// Still running near the route's deadline.
	never := make(chan struct{})
	defer close(never)
	rec = answer("install-slow-1", answerMargin+300*time.Millisecond, func(context.Context) (any, error) { <-never; return nil, nil })
	if rec.Code != http.StatusAccepted || rec.Header().Get("Location") != "/api/v1/helm/operations/install-slow-1" {
		t.Errorf("slow: %d %q %s", rec.Code, rec.Header().Get("Location"), rec.Body)
	}

	for _, v := range []string{"respond-async", "wait=10, respond-async", "Respond-Async; foo"} {
		r := httptest.NewRequest(http.MethodPost, "/", nil)
		r.Header.Set("Prefer", v)
		if !prefersAsync(r) {
			t.Errorf("Prefer: %s not seen as async", v)
		}
	}
	if prefersAsync(httptest.NewRequest(http.MethodPost, "/", nil)) {
		t.Error("no Prefer seen as async")
	}
}

// waitForOperation is operation id once it is done.
func waitForOperation(t *testing.T, h *HelmHandler, r *http.Request, id string) HelmOperation {
	t.Helper()
	for range 500 {
		if op, ok := h.ops.get(r, id); ok && op.Done {
			return op
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("operation %s didn't end", id)
	return HelmOperation{}
}

// At shutdown, operations still running near the deadline are stopped,
// and those that still don't end are named. Each has an audit record from
// its start; its end is recorded before Wait returns, or as unknown.
func TestHelmOperationsWaitAtShutdown(t *testing.T) {
	t.Parallel()
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	classify := func(err error) (string, int, string) { return classifySDKError(err, "install", "web", "shop") }
	if n := h.Wait(context.Background(), time.Now()); n != 0 {
		t.Errorf("nothing running, %d left", n)
	}
	ring := audit.NewRing(20)
	audited := audit.Middleware(audit.NewAuditor(zerolog.Nop()).WithRing(ring))
	start := func(id, name string, run helmRun) {
		audited(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			audit.Target(r.Context(), "shop", name)
			op, _ := h.ops.start(r, id, "install", "shop", name)
			h.startInBackground(r, op, time.Hour, run, classify)
			h.answerOperation(w, r, op, http.StatusCreated)
		})).ServeHTTP(httptest.NewRecorder(), asyncRequest(httptest.NewRequest(http.MethodPost, "/api/v1/helm/releases", strings.NewReader("{}"))))
	}
	start("quick-12345678", "quick", func(context.Context) (any, error) {
		time.Sleep(20 * time.Millisecond)
		return "ok", nil
	})
	// Helm's install ends when its context does, and marks the release failed.
	start("stoppable-1234", "web", func(ctx context.Context) (any, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})
	// A rollback takes no context.
	never := make(chan struct{})
	defer close(never)
	start("stuck-12345678", "api", func(context.Context) (any, error) {
		<-never
		return nil, nil
	})
	if got := ring.Recent(0); len(got) != 3 || got[0].Result != audit.ResultAccepted {
		t.Fatalf("records at the start: %+v", got)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	began := time.Now()
	if n := h.Wait(ctx, time.Now().Add(100*time.Millisecond)); n != 1 {
		t.Errorf("%d operations left, want the rollback", n)
	}
	if took := time.Since(began); took > time.Second {
		t.Errorf("waited %s", took)
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	if got, _ := h.ops.get(req, "quick-12345678"); got.Error != "" || !got.Done {
		t.Errorf("quick = %+v", got)
	}
	if got, _ := h.ops.get(req, "stoppable-1234"); !got.Done || got.Error == "" {
		t.Errorf("stopped = %+v", got)
	}
	results := map[string]audit.ActionResult{}
	for _, e := range ring.Recent(0) {
		if e.Result != audit.ResultAccepted {
			results[e.Name] = e.Result
		}
	}
	if results["quick"] != audit.ResultSuccess || results["web"] != audit.ResultFailure || results["api"] != audit.ResultUnknown {
		t.Errorf("recorded ends: %v", results)
	}
}

func TestHelmReleaseRevisionParam(t *testing.T) {
	t.Parallel()
	h := NewHelmHandler(k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil))
	r := http.NewServeMux()
	h.RegisterRoutes(r)
	for _, path := range []string{
		"/api/v1/helm/releases/shop/web/values?revision=abc",
		"/api/v1/helm/releases/shop/web/values?revision=0",
		"/api/v1/helm/releases/shop/web?revision=-1",
	} {
		if rec := apiGet(t, r, path); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d", path, rec.Code)
		}
	}
}
