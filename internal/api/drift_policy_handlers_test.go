// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/store"
)

func createDriftPolicy(t *testing.T, body string) *httptest.ResponseRecorder {
	t.Helper()
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	mux := http.NewServeMux()
	NewDriftHandler(s, nil).RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/drift/policies", strings.NewReader(body)))
	return rec
}

// A schedule the scheduler can't run isn't saved, so no policy looks
// scheduled and never runs.
func TestCreateDriftPolicy_RefusesASchedule(t *testing.T) {
	t.Parallel()
	rec := createDriftPolicy(t, `{"name": "prod-vs-staging", "referenceCluster": "prod", "targetClusters": ["staging"], "schedule": "0 9 * * FOO"}`)
	requireStatus(t, rec, http.StatusBadRequest)
	if body := rec.Body.String(); !strings.Contains(body, `the day of week \"FOO\" isn't 0-7 or SUN-SAT`) {
		t.Errorf("body = %s, want what is wrong with the schedule", body)
	}

	rec = createDriftPolicy(t, `{"name": "prod-vs-staging", "referenceCluster": "prod", "targetClusters": ["staging"], "schedule": "0 9 * * MON-FRI"}`)
	requireStatus(t, rec, http.StatusCreated)
}

// Spaces around a schedule, which robfig/cron and a CronJob refuse around
// a descriptor, are dropped before the policy is saved, so the schedule
// saved is the one that runs; one of only spaces is no schedule.
func TestCreateDriftPolicy_TrimsTheSchedule(t *testing.T) {
	t.Parallel()
	for schedule, want := range map[string]string{" @daily ": "@daily", "\t0 9 * * MON  ": "0 9 * * MON", "  ": ""} {
		body, _ := json.Marshal(map[string]any{"name": "p", "referenceCluster": "prod", "targetClusters": []string{"staging"}, "schedule": schedule})
		rec := createDriftPolicy(t, string(body))
		if rec.Code != http.StatusCreated {
			t.Errorf("%q: status = %d, want 201; body = %s", schedule, rec.Code, rec.Body.String())
			continue
		}
		var got struct{ Data store.DriftPolicy }
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got.Data.Schedule != want {
			t.Errorf("%q: saved schedule %q, want %q", schedule, got.Data.Schedule, want)
		}
	}
}

// The reference isn't compared with itself.
func TestCreateDriftPolicy_LeavesTheReferenceOutOfTheTargets(t *testing.T) {
	t.Parallel()
	rec := createDriftPolicy(t, `{"name": "p", "referenceCluster": "prod", "targetClusters": ["prod", "staging"]}`)
	requireStatus(t, rec, http.StatusCreated)
	var body struct{ Data store.DriftPolicy }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(body.Data.TargetClusters, []string{"staging"}) {
		t.Errorf("targets = %v, want [staging]", body.Data.TargetClusters)
	}

	rec = createDriftPolicy(t, `{"name": "p", "referenceCluster": "prod", "targetClusters": ["prod"]}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

// A policy saved with a schedule the scheduler can't run, as an older
// KubeGlass took, is listed with why it never runs.
func TestListDriftPolicies_SaysWhyAScheduleNeverRuns(t *testing.T) {
	t.Parallel()
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	for _, p := range []*store.DriftPolicy{
		{ID: "p-bad", Name: "prod-vs-staging", ReferenceCluster: "prod", TargetClusters: []string{"staging"}, Enabled: true, Schedule: "0-60/5 * * * *"},
		{ID: "p-good", Name: "prod-vs-dev", ReferenceCluster: "prod", TargetClusters: []string{"dev"}, Enabled: true, Schedule: "@daily"},
		{ID: "p-manual", Name: "prod-vs-qa", ReferenceCluster: "prod", TargetClusters: []string{"qa"}, Enabled: true},
	} {
		if err := s.SaveDriftPolicy(p); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	NewDriftHandler(s, nil).RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/drift/policies", nil))
	requireStatus(t, rec, http.StatusOK)
	var body struct {
		Data []struct {
			Name          string `json:"name"`
			Schedule      string `json:"schedule"`
			ScheduleError string `json:"scheduleError"`
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Data) != 3 {
		t.Fatalf("data = %+v, want the three policies", body.Data)
	}
	for _, p := range body.Data {
		want := ""
		if p.Name == "prod-vs-staging" {
			want = `"60" in the minute "0-60/5" isn't 0-59`
		}
		if p.ScheduleError != want {
			t.Errorf("%s (%q): scheduleError %q, want %q", p.Name, p.Schedule, p.ScheduleError, want)
		}
	}
}
