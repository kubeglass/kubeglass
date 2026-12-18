// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"
)

// testdata/route-timeouts.json is RouteTimeouts in seconds; the web app's
// test checks its own table against it, so the page waits as long as the
// server lets each route run. Run with -update after changing one.
func TestRouteTimeoutsMatchTheirTestdata(t *testing.T) {
	t.Parallel()
	seconds := map[string]int{}
	for pattern, d := range RouteTimeouts {
		if d%time.Second != 0 {
			t.Errorf("%s: %s isn't whole seconds", pattern, d)
		}
		seconds[pattern] = int(d / time.Second)
	}
	got, err := json.MarshalIndent(seconds, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	const path = "testdata/route-timeouts.json"
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil { //nolint:gosec // G306: a test fixture
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Errorf("RouteTimeouts changed; run go test -run TestRouteTimeoutsMatchTheirTestdata -update and update web/src/lib/route-timeouts.ts\ngot:\n%s\nwant:\n%s", got, want)
	}
}

func TestAnswerByAndStartBy(t *testing.T) {
	t.Parallel()
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	if by := startBy(r, time.Minute); !by.IsZero() || tooLate(by) {
		t.Errorf("without a deadline: startBy = %v", by)
	}
	ctx, cancel := answerBy(r)
	if _, ok := ctx.Deadline(); ok {
		t.Error("answerBy made up a deadline")
	}
	cancel()

	deadline := time.Now().Add(20 * time.Second)
	timed, stop := contextWithDeadline(r, deadline)
	defer stop()
	ctx, cancel = answerBy(timed)
	defer cancel()
	if dl, _ := ctx.Deadline(); !dl.Equal(deadline.Add(-answerMargin)) {
		t.Errorf("answerBy ends at %v, want %v", dl, deadline.Add(-answerMargin))
	}
	if by := startBy(timed, 10*time.Second); !by.Equal(deadline.Add(-answerMargin-10*time.Second)) || tooLate(by) {
		t.Errorf("startBy = %v", by)
	}
	if !tooLate(startBy(timed, 30*time.Second)) {
		t.Error("work longer than the time left may still start")
	}
}

func contextWithDeadline(r *http.Request, dl time.Time) (*http.Request, func()) {
	ctx, cancel := context.WithDeadline(r.Context(), dl)
	return r.WithContext(ctx), cancel
}
