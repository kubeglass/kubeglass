// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"

	"github.com/kubeglass/kubeglass/internal/updates"
)

// UpdateChecker is what the Updates API reads: updates.Checker.
type UpdateChecker interface {
	Status(ctx context.Context) updates.Status
	CheckNow(ctx context.Context) updates.Status
}

// UpdatesHandler serves whether a newer KubeGlass is out. Only admins may
// use it (middleware adminRoutes).
type UpdatesHandler struct {
	checker UpdateChecker
}

// NewUpdatesHandler serves checker's results.
func NewUpdatesHandler(checker UpdateChecker) *UpdatesHandler {
	return &UpdatesHandler{checker: checker}
}

// RegisterRoutes mounts the Updates API.
func (h *UpdatesHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/updates", h.handleStatus)
	r.HandleFunc("POST /api/v1/updates/check", h.handleCheck)
}

// GET /api/v1/updates: the last check, checking first if none has run.
func (h *UpdatesHandler) handleStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, Response{Data: h.checker.Status(r.Context())})
}

// POST /api/v1/updates/check: check now (at most every few seconds).
func (h *UpdatesHandler) handleCheck(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, Response{Data: h.checker.CheckNow(r.Context())})
}
