// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/healthscan"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// HealthScanHandler groups health scan endpoints.
type HealthScanHandler struct {
	kubeManager *k8s.KubeManager
	logger      zerolog.Logger
}

// NewHealthScanHandler wires up health-scan routes.
func NewHealthScanHandler(km *k8s.KubeManager) *HealthScanHandler {
	return &HealthScanHandler{
		kubeManager: km,
		logger:      log.With().Str("component", "api-healthscan").Logger(),
	}
}

// RegisterRoutes mounts health scan routes on the API router.
func (h *HealthScanHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/health-scan", h.handleHealthScanGet)
	r.HandleFunc("POST /api/v1/health-scan", h.handleHealthScanPost)
}

// handleHealthScanGet runs a cluster-wide health scan with optional query params.
//
// GET /api/v1/health-scan?namespace=default&category=pods&includeSystem=true
//
// Kinds the user may not list across the cluster are read in each
// namespace they can see; skippedNamespaces and unavailable say what the
// scan couldn't read.
func (h *HealthScanHandler) handleHealthScanGet(w http.ResponseWriter, r *http.Request) {
	opts := healthscan.ScanOptions{}

	if ns := r.URL.Query().Get("namespace"); ns != "" {
		opts.Namespaces = []string{ns}
	}
	if cat := r.URL.Query().Get("category"); cat != "" {
		opts.Categories = []string{cat}
	}
	if r.URL.Query().Get("includeSystem") == "true" {
		opts.IncludeSystem = true
	}

	h.runScan(w, r, opts)
}

// handleHealthScanPost runs a scoped health scan from a JSON body.
//
// POST /api/v1/health-scan
// Body: {"namespaces": ["default", "production"], "categories": ["pods", "security"]}
func (h *HealthScanHandler) handleHealthScanPost(w http.ResponseWriter, r *http.Request) {
	var opts healthscan.ScanOptions
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&opts); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_body",
			"request body must be a JSON ScanOptions object")
		return
	}
	h.runScan(w, r, opts)
}

// scanCacheTTL is how long a scan result is reused. A scan lists 14 types
// across the cluster, and the dashboard asks for one on every visit.
const scanCacheTTL = time.Minute

var scanResults = util.NewTTLCache[*healthscan.ScanResult](scanCacheTTL, 100)

// runScan performs the actual scan and writes the response.
func (h *HealthScanHandler) runScan(w http.ResponseWriter, r *http.Request, opts healthscan.ScanOptions) {
	clients := h.kubeManager.Request(r.Context())
	optsKey, _ := json.Marshal(opts)
	// By the clients' BaseID too: a context pointed at another cluster gets
	// new clients, and a scan of the old cluster isn't its.
	key := clients.Context + "\x00" + strconv.FormatUint(clients.BaseID(), 10) + "\x00" + clients.Identity() + "\x00" + string(optsKey)
	if r.URL.Query().Get("refresh") != "true" {
		if cached, ok := scanResults.Get(key); ok {
			writeJSON(w, http.StatusOK, Response{Data: cached})
			return
		}
	}
	// A user who may list neither a kind nor the namespaces cluster-wide
	// gets their context's namespace scanned.
	scanner := healthscan.NewScanner(clients.Clientset).WithFallbackNamespace(h.kubeManager.ContextNamespace(clients.Context))

	result, err := scanner.Scan(r.Context(), opts)
	if errors.Is(err, healthscan.ErrNothingReadable) {
		writeError(w, r, http.StatusForbidden, "scan_forbidden",
			"You can't list pods in any namespace this scan covers. Choose a namespace you can read.")
		return
	}
	if err != nil {
		h.logger.Error().Err(err).Msg("Health scan failed")
		writeJSON(w, http.StatusInternalServerError, ErrorResponse{
			Error:   "scan_failed",
			Message: "Health scan failed",
		})
		return
	}

	scanResults.Set(key, result)
	writeJSON(w, http.StatusOK, Response{Data: result})
}
