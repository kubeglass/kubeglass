// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"

	"github.com/kubeglass/kubeglass/internal/updates"
)

type fakeUpdateChecker struct {
	status, checked updates.Status
	checks          int
}

func (f *fakeUpdateChecker) Status(context.Context) updates.Status { return f.status }
func (f *fakeUpdateChecker) CheckNow(context.Context) updates.Status {
	f.checks++
	return f.checked
}

func TestUpdatesHandler(t *testing.T) {
	t.Parallel()
	fake := &fakeUpdateChecker{
		status:  updates.Status{Enabled: true, Release: true, Current: "1.0.1", Latest: "1.0.2", Available: true, Install: updates.Install{Method: updates.MethodHomebrew, Commands: []string{"brew upgrade kubeglass/tap/kubeglass"}}},
		checked: updates.Status{Enabled: true, Release: true, Current: "1.0.1", Latest: "1.0.3", Available: true},
	}
	mux := http.NewServeMux()
	NewUpdatesHandler(fake).RegisterRoutes(mux)

	rec := apiGet(t, mux, "/api/v1/updates")
	requireStatus(t, rec, http.StatusOK)
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	var got struct {
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	install, _ := got.Data["install"].(map[string]any)
	if got.Data["latest"] != "1.0.2" || got.Data["available"] != true || install["method"] != "homebrew" {
		t.Errorf("GET body = %s", rec.Body.String())
	}

	rec = apiPost(t, mux, "/api/v1/updates/check", "")
	requireStatus(t, rec, http.StatusOK)
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if fake.checks != 1 || got.Data["latest"] != "1.0.3" {
		t.Errorf("POST: %d checks, body %s", fake.checks, rec.Body.String())
	}
}
