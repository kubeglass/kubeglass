// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/frontend"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
	"github.com/kubeglass/kubeglass/internal/version"
)

// runDemoMode starts a lightweight HTTP server that serves the embedded
// frontend with demo mode enabled. No Kubernetes cluster is needed.
//
// All other /api/ paths return 403 with a clear demo-mode message so users
// understand that mutations and live data require a real cluster.
func runDemoMode(ctx context.Context, cfg *config.AppConfig, ln net.Listener, ui *announcer, drainTimeout time.Duration, startTime time.Time) error {
	log.Info().Msg("starting in DEMO MODE - no Kubernetes cluster required")

	router := demoRoutes()

	// Serve the embedded web UI with SPA fallback.
	serveEmbeddedUI(router, cfg.BasePath)

	srv := &http.Server{
		Handler:           middleware.Chain(router, middleware.SecurityHeaders(nil, middleware.ForBasePath(cfg.BasePath)), middleware.BasePath(cfg.BasePath, middleware.RootPaths{Probes: []string{"/healthz"}})),
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 20,
	}

	serverErr := make(chan error, 1)
	util.SafeGoNamed("demo-server", func() {
		log.Info().
			Int("port", cfg.Port).
			Bool("tls", false).
			Msg("Starting KubeGlass demo server")
		serverErr <- srv.Serve(ln)
	})

	log.Info().
		Int("port", cfg.Port).
		Dur("startup_time", time.Since(startTime)).
		Msg("KubeGlass demo mode is ready - open your browser")

	ui.demo()
	defer ui.stopped()

	select {
	case <-ctx.Done():
		log.Info().Msg("shutdown signal received - stopping demo server")
	case err := <-serverErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("demo server error: %w", err)
		}
	}

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), drainTimeout)
	defer shutdownCancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Error().Err(err).Msg("error during demo server shutdown")
	}

	log.Info().Msg("KubeGlass demo server shut down - goodbye!")
	return nil
}

// demoRoutes is the demo backend's API: the probes, the demo flag the UI
// reads at start, and demo_mode 403s for everything else under /api/ and
// /ws/. The UI's own files go on it after.
func demoRoutes() *http.ServeMux {
	router := http.NewServeMux()

	// Health probe - identical contract to normal mode so Docker HEALTHCHECK
	// and load-balancer probes work without reconfiguration.
	router.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(version.HTTPHeader, version.GetVersionInfo().Version)
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})

	// Runtime demo-mode config endpoint. The frontend fetches this at startup
	// to decide whether to activate the client-side demo-data layer. This
	// decouples the demo flag from build-time environment variables so the
	// same binary supports both modes.
	router.HandleFunc("GET /api/v1/demo-config", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"demoMode":true}`))
	})

	// Catch-all for /api/ - return 403 so the UI (and curious developers)
	// get a clear signal that the backend is in demo mode.
	router.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"demo_mode","message":"KubeGlass is running in demo mode. Connect a Kubernetes cluster to use live features."}`))
	})

	// WebSocket catch-all - reject upgrades cleanly in demo mode.
	router.HandleFunc("/ws/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"demo_mode","message":"WebSocket connections are not available in demo mode."}`))
	})
	return router
}

// serveEmbeddedUI serves the embedded UI with a fallback to index.html for
// client-side routes, with the UI's Content-Security-Policy, for a router
// served under basePath (middleware.BasePath). Demo and setup mode use it;
// the full server serves the UI with the same handler, frontend.UI
// (server.serveFrontend).
func serveEmbeddedUI(router *http.ServeMux, basePath string) {
	distFS, err := fs.Sub(frontend.DistFS, "dist")
	if err != nil {
		log.Error().Err(err).Msg("Failed to create sub-filesystem for the web UI; it will not be served")
		return
	}
	serveUI(router, distFS, basePath)
}

// serveUI is serveEmbeddedUI for the UI's files in distFS, with the live
// server's headers (frontend.UI).
func serveUI(router *http.ServeMux, distFS fs.FS, basePath string) {
	cachedIndex, err := fs.ReadFile(distFS, "index.html")
	if err != nil {
		log.Warn().Err(err).Msg("No index.html found in embedded frontend - SPA fallback will be unavailable")
	} else {
		cachedIndex = frontend.Index(cachedIndex, basePath, version.GetVersionInfo().Version)
	}
	router.Handle("/", frontend.NewUI(distFS, cachedIndex, func() string { return frontend.ContentSecurityPolicy(nil) }))
}
