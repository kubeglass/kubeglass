// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/drift"
	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/util"
)

// DriftHandler groups drift policy and scan result endpoints.
type DriftHandler struct {
	store  *store.Store
	engine *drift.Engine
	logger zerolog.Logger
}

// NewDriftHandler wires up drift policy and scan result routes.
func NewDriftHandler(st *store.Store, engine *drift.Engine) *DriftHandler {
	return &DriftHandler{
		store:  st,
		engine: engine,
		logger: log.With().Str("component", "api-drift").Logger(),
	}
}

// RegisterRoutes mounts drift routes on the API router.
func (h *DriftHandler) RegisterRoutes(r *http.ServeMux) {
	// Policy CRUD.
	r.HandleFunc("GET /api/v1/drift/policies", h.handleListPolicies)
	r.HandleFunc("POST /api/v1/drift/policies", h.handleCreatePolicy)
	r.HandleFunc("DELETE /api/v1/drift/policies/{id}", h.handleDeletePolicy)

	// Scan operations.
	r.HandleFunc("POST /api/v1/drift/scan", h.handleAdHocScan)
	r.HandleFunc("POST /api/v1/drift/policies/{id}/run", h.handleRunPolicy)

	// Result queries.
	r.HandleFunc("GET /api/v1/drift/results", h.handleListResults)
}

// Policy CRUD

// listedDriftPolicy is a policy as GET /api/v1/drift/policies lists it.
// ScheduleError says why the scheduler can't run its schedule, which a
// KubeGlass that took more schedules may have saved.
type listedDriftPolicy struct {
	*store.DriftPolicy
	ScheduleError string `json:"scheduleError,omitempty"`
}

func (h *DriftHandler) handleListPolicies(w http.ResponseWriter, _ *http.Request) {
	policies, err := h.store.ListDriftPolicies()
	if err != nil {
		h.logger.Error().Err(err).Str("action", "list_drift_policies").Msg("failed to list drift policies")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error: "store_error", Message: "failed to list drift policies",
		})
		return
	}
	listed := make([]listedDriftPolicy, 0, len(policies))
	for _, p := range policies {
		l := listedDriftPolicy{DriftPolicy: p}
		if p.Schedule != "" {
			if err := drift.ValidateSchedule(p.Schedule); err != nil {
				l.ScheduleError = err.Error()
			}
		}
		listed = append(listed, l)
	}
	writeJSON(w, http.StatusOK, Response{Data: listed})
}

func (h *DriftHandler) handleCreatePolicy(w http.ResponseWriter, r *http.Request) {
	var policy store.DriftPolicy
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&policy); err != nil {
		h.logger.Error().Err(err).Str("action", "decode_create_policy").Msg("invalid JSON in create policy request")
		writeJSON(w, http.StatusBadRequest, ErrorResponse{
			Error: "invalid_body", Message: "Invalid JSON in request body",
		})
		return
	}

	if policy.Name == "" {
		writeJSON(w, http.StatusBadRequest, ErrorResponse{
			Error: "validation_error", Message: "Policy name is required",
		})
		return
	}
	if policy.ReferenceCluster == "" {
		writeJSON(w, http.StatusBadRequest, ErrorResponse{
			Error: "validation_error", Message: "Reference cluster is required",
		})
		return
	}
	// The reference isn't compared with itself.
	policy.TargetClusters = slices.DeleteFunc(policy.TargetClusters, func(c string) bool { return c == policy.ReferenceCluster })
	if len(policy.TargetClusters) == 0 {
		writeJSON(w, http.StatusBadRequest, ErrorResponse{
			Error: "validation_error", Message: "A target cluster other than the reference cluster is required",
		})
		return
	}
	// Spaces around the schedule are dropped, so the schedule saved is
	// the one that runs; robfig/cron and a CronJob refuse them around a
	// descriptor. A schedule the scheduler can't run would never run,
	// with nothing to say so.
	policy.Schedule = strings.TrimSpace(policy.Schedule)
	if policy.Schedule != "" {
		if err := drift.ValidateSchedule(policy.Schedule); err != nil {
			writeJSON(w, http.StatusBadRequest, ErrorResponse{
				Error: "validation_error", Message: "Schedule: " + err.Error(),
			})
			return
		}
	}

	if err := h.store.SaveDriftPolicy(&policy); err != nil {
		h.logger.Error().Err(err).Str("action", "save_drift_policy").Msg("failed to save drift policy")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error: "store_error", Message: "failed to save drift policy",
		})
		return
	}

	writeJSON(w, http.StatusCreated, Response{Data: policy})
}

func (h *DriftHandler) handleDeletePolicy(w http.ResponseWriter, r *http.Request) {
	id, ok := requireValidID(w, r, "id")
	if !ok {
		return
	}

	if err := h.store.DeleteDriftPolicy(id); err != nil {
		h.logger.Error().Err(err).Str("action", "delete_drift_policy").Str("id", id).Msg("failed to delete drift policy")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error: "store_error", Message: "failed to delete drift policy",
		})
		return
	}

	writeJSON(w, http.StatusNoContent, nil)
}

// Scan operations

// adHocScanRequest is the body for POST /drift/scan.
type adHocScanRequest struct {
	ReferenceCluster string   `json:"referenceCluster"`
	TargetClusters   []string `json:"targetClusters"`
}

func (h *DriftHandler) handleAdHocScan(w http.ResponseWriter, r *http.Request) {
	var req adHocScanRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		h.logger.Error().Err(err).Str("action", "decode_adhoc_scan").Msg("invalid JSON in ad-hoc scan request")
		writeJSON(w, http.StatusBadRequest, ErrorResponse{
			Error: "invalid_body", Message: "Invalid JSON in request body",
		})
		return
	}

	if req.ReferenceCluster == "" || len(req.TargetClusters) == 0 {
		writeJSON(w, http.StatusBadRequest, ErrorResponse{
			Error: "validation_error", Message: "referenceCluster and targetClusters are required",
		})
		return
	}

	// The scan ends before the request does: targets left unscanned are
	// in the result's unscanned.
	ctx, cancel := answerBy(r)
	defer cancel()
	result, err := h.engine.RunAdHocScan(ctx, req.ReferenceCluster, req.TargetClusters)
	if err != nil {
		h.logger.Error().Err(err).Msg("Ad-hoc drift scan failed")
		writeScanError(w, err, "ad-hoc drift scan failed")
		return
	}

	writeJSON(w, http.StatusOK, Response{Data: result})
}

func (h *DriftHandler) handleRunPolicy(w http.ResponseWriter, r *http.Request) {
	id, ok := requireValidID(w, r, "id")
	if !ok {
		return
	}

	policy, err := h.store.GetDriftPolicy(id)
	if err != nil {
		h.logger.Error().Err(err).Str("action", "get_policy_for_run").Str("id", id).Msg("failed to get drift policy for run")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error: "store_error", Message: "failed to retrieve drift policy",
		})
		return
	}
	if policy == nil {
		writeJSON(w, http.StatusNotFound, ErrorResponse{
			Error: "not_found", Message: "Policy not found",
		})
		return
	}

	ctx, cancel := answerBy(r)
	defer cancel()
	result, err := h.engine.RunScan(ctx, policy)
	if err != nil {
		h.logger.Error().Err(err).Str("policy", policy.Name).Msg("Policy drift scan failed")
		writeScanError(w, err, "policy drift scan failed")
		return
	}

	writeJSON(w, http.StatusOK, Response{Data: result})
}

// writeScanError answers a drift scan that failed: 504 when the request's
// time ran out for the reference cluster or for any target, though others
// failed for other reasons, else 500 with failed.
func writeScanError(w http.ResponseWriter, err error, failed string) {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		writeJSON(w, http.StatusGatewayTimeout, ErrorResponse{
			Error: "scan_timeout", Message: "the clusters weren't scanned in time; run the scan again",
		})
		return
	}
	writeJSON(w, http.StatusInternalServerError, ErrorResponse{Error: "scan_failed", Message: failed})
}

// Result queries

func (h *DriftHandler) handleListResults(w http.ResponseWriter, r *http.Request) {
	opts := store.ListDriftResultsOptions{}

	if s := r.URL.Query().Get("since"); s != "" {
		t, err := time.Parse(time.RFC3339, s)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, ErrorResponse{
				Error: "invalid_param", Message: "since must be in RFC3339 format",
			})
			return
		}
		opts.Since = t
	}
	if s := r.URL.Query().Get("until"); s != "" {
		t, err := time.Parse(time.RFC3339, s)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, ErrorResponse{
				Error: "invalid_param", Message: "until must be in RFC3339 format",
			})
			return
		}
		opts.Until = t
	}
	if s := r.URL.Query().Get("policyRef"); s != "" {
		opts.PolicyRef = s
	}
	if s := r.URL.Query().Get("limit"); s != "" {
		n, err := util.ParseIntRange(s, "limit", 1, 10000)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, ErrorResponse{
				Error: "invalid_param", Message: err.Error(),
			})
			return
		}
		opts.Limit = n
	}
	if s := r.URL.Query().Get("offset"); s != "" {
		n, err := util.ParseIntRange(s, "offset", 0, 100000)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, ErrorResponse{
				Error: "invalid_param", Message: err.Error(),
			})
			return
		}
		opts.Offset = n
	}

	results, err := h.store.ListDriftResults(opts)
	if err != nil {
		h.logger.Error().Err(err).Str("action", "list_drift_results").Msg("failed to list drift results")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error: "store_error", Message: "failed to list drift results",
		})
		return
	}

	writeJSON(w, http.StatusOK, Response{Data: results})
}
