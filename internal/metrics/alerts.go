// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

// The AlertManager polls a Prometheus Alertmanager's HTTP API
// (GET /api/v2/alerts) every RefreshInterval, 30 seconds by default, and
// keeps the firing alerts for the API handlers to read.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/util"
)

// Configuration constants for Alertmanager integration

const (
	// alertmanagerAlertsPath is the Alertmanager v2 API path for fetching
	// active alerts.
	alertmanagerAlertsPath = "/api/v2/alerts?active=true"

	// alertFetchTimeout is the timeout for a single Alertmanager API call
	// when fetching alerts.
	alertFetchTimeout = 10 * time.Second

	// alertResponseBodyLimit caps the Alertmanager response we read (4 MiB,
	// enough for thousands of alerts).
	alertResponseBodyLimit int64 = 4 << 20
)

// AlertSeverity encodes the importance level of an alert.
type AlertSeverity string

const (
	// SeverityCritical represents the highest priority alerts that need
	// immediate attention (e.g. node down, PVC full).
	SeverityCritical AlertSeverity = "critical"

	// SeverityWarning represents alerts that may escalate if not addressed
	// (e.g. high CPU for extended period).
	SeverityWarning AlertSeverity = "warning"

	// SeverityInfo represents low-priority informational alerts.
	SeverityInfo AlertSeverity = "info"
)

// Alert represents a single Prometheus alert in a form convenient for the
// KubeGlass UI.  Fields are extracted from the Alertmanager API response
// and normalized for consistent frontend consumption.
type Alert struct {
	// Name is the alert rule name (e.g. "KubePodCrashLooping").
	Name string `json:"name"`

	Severity AlertSeverity `json:"severity"`

	// Namespace is the Kubernetes namespace the alert applies to, if any.
	// Empty for cluster-scoped alerts.
	Namespace string `json:"namespace,omitempty"`

	// Pod is the pod name the alert is associated with, if applicable.
	Pod string `json:"pod,omitempty"`

	// Message is a human-readable description of the alert condition.
	Message string `json:"message"`

	// FiringSince is the time the alert transitioned to the "firing" state.
	FiringSince time.Time `json:"firingSince"`

	// Labels contains the full Prometheus label set for advanced filtering.
	Labels map[string]string `json:"labels"`

	// Annotations contains the Prometheus annotations (summary, description,
	// runbook_url, etc.).
	Annotations map[string]string `json:"annotations,omitempty"`

	// Fingerprint is the Alertmanager-assigned unique identifier for this
	// alert instance, useful for deduplication.
	Fingerprint string `json:"fingerprint,omitempty"`
}

// AlertManager

// AlertManager polls the Alertmanager HTTP API (Refresh) and caches the
// firing alerts. It is safe for concurrent use.
type AlertManager struct {
	// endpoint returns the Alertmanager to poll; see AlertManagerConfig.
	endpoint AlertmanagerEndpoint

	// mu guards the alerts slice and answered.
	mu sync.RWMutex

	// alerts holds the most-recently fetched set of firing alerts.
	alerts []Alert

	// answered is set by the first Refresh that succeeds; until then alerts
	// is empty because nothing has been asked yet, not because none fire.
	answered bool

	// stopCh is closed when Close() is called, stopping the background
	// refresh goroutine.
	stopCh chan struct{}

	// closeOnce makes Close() idempotent.
	closeOnce sync.Once

	// logger is a child logger with component="alert-manager" for structured output.
	logger zerolog.Logger
}

// errNoAlertmanager means no Alertmanager is configured or installed.
var errNoAlertmanager = errors.New("no alertmanager")

// AlertmanagerEndpoint returns the base URL and HTTP client for the
// Alertmanager to use. An empty URL means there is no Alertmanager.
type AlertmanagerEndpoint func(ctx context.Context) (baseURL string, client *http.Client, err error)

// AlertManagerConfig holds configuration for creating an AlertManager.
type AlertManagerConfig struct {
	// Endpoint is called on every refresh, so a URL changed in settings or an
	// Alertmanager installed later is picked up without a restart.
	Endpoint AlertmanagerEndpoint

	// RefreshInterval controls how often the AlertManager polls for new
	// alerts.  Defaults to 30 s if zero.
	RefreshInterval time.Duration

	// HTTPTimeout sets the timeout for individual Alertmanager API calls.
	// Defaults to 10 s if zero.
	HTTPTimeout time.Duration
}

// NewAlertManagerWithContext starts polling the Alertmanager API in the
// background at the configured interval. The context is used for:
//   - Alertmanager auto-discovery (if no URL is configured).
//   - The background refresh loop: canceling ctx stops it, so the loop ends
//     cleanly when the server's root context is canceled.
//
// Avoids hard-coding context.Background() so the alert manager
// participates in the server's graceful shutdown lifecycle.
func NewAlertManagerWithContext(ctx context.Context, cfg AlertManagerConfig) *AlertManager {
	// Apply defaults.
	if cfg.RefreshInterval == 0 {
		cfg.RefreshInterval = 30 * time.Second
	}
	if cfg.HTTPTimeout == 0 {
		cfg.HTTPTimeout = 10 * time.Second
	}

	endpoint := cfg.Endpoint
	if endpoint == nil {
		endpoint = func(context.Context) (string, *http.Client, error) { return "", nil, nil }
	}

	am := &AlertManager{
		endpoint: endpoint,
		alerts:   make([]Alert, 0),
		stopCh:   make(chan struct{}),
		logger:   log.With().Str("component", "alert-manager").Logger(),
	}

	// Start the background polling loop with the caller-supplied context
	// so that cancellation propagates cleanly on shutdown.
	util.SafeGoNamed("alert-refresh-loop", func() { am.refreshLoop(ctx, cfg.RefreshInterval) })

	return am
}

// Alert retrieval (public, read-only methods)

// GetFiringAlerts returns all currently firing alerts.  The returned slice
// is a copy and safe to mutate.
func (am *AlertManager) GetFiringAlerts() []Alert {
	am.mu.RLock()
	defer am.mu.RUnlock()

	out := make([]Alert, len(am.alerts))
	copy(out, am.alerts)
	return out
}

// Answered reports whether a refresh has succeeded, so GetFiringAlerts is
// what fires (none, with no Alertmanager to poll) and not what was there
// before the first answer.
func (am *AlertManager) Answered() bool {
	am.mu.RLock()
	defer am.mu.RUnlock()
	return am.answered
}

// GetAlertsBySeverity returns firing alerts filtered to the given severity
// level (critical, warning, info).
func (am *AlertManager) GetAlertsBySeverity(severity AlertSeverity) []Alert {
	am.mu.RLock()
	defer am.mu.RUnlock()

	var out []Alert
	for _, a := range am.alerts {
		if a.Severity == severity {
			out = append(out, a)
		}
	}
	return out
}

// Lifecycle

// Close stops the background refresh goroutine. After Close returns, no
// further automatic refreshes will occur.
// In-flight API calls may still complete. Safe to call multiple times.
func (am *AlertManager) Close() {
	am.closeOnce.Do(func() {
		am.logger.Info().Msg("Shutting down alert manager")
		close(am.stopCh)
	})
}

// Refresh fetches the current set of firing alerts from the Alertmanager
// API and replaces the cached list.  It is safe to call concurrently and
// is also invoked periodically by the background goroutine.
func (am *AlertManager) Refresh(ctx context.Context) error {
	alerts, err := am.fetchAlerts(ctx)
	if errors.Is(err, errNoAlertmanager) {
		alerts, err = []Alert{}, nil // nothing to poll; not an error
	}
	if err != nil {
		return err
	}

	// Sort by severity (critical first), then by firing time (newest first).
	sort.Slice(alerts, func(i, j int) bool {
		if severityRank(alerts[i].Severity) != severityRank(alerts[j].Severity) {
			return severityRank(alerts[i].Severity) < severityRank(alerts[j].Severity)
		}
		return alerts[i].FiringSince.After(alerts[j].FiringSince)
	})

	am.mu.Lock()
	am.alerts = alerts
	am.answered = true
	am.mu.Unlock()

	return nil
}

// refreshLoop calls Refresh periodically until stopCh is closed.
// The parent context allows the caller to propagate cancellation (e.g. from
// server shutdown) so that in-flight HTTP requests are canceled promptly.
func (am *AlertManager) refreshLoop(ctx context.Context, interval time.Duration) {
	// Derive a cancelable context that is also canceled when stopCh closes,
	// so both the parent context and Close() can stop the loop.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel() // Ensure context resources are released when the loop exits.
	util.SafeGoNamed("alert-stopch-bridge", func() {
		select {
		case <-am.stopCh:
			cancel()
		case <-ctx.Done():
		}
	})

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	am.logger.Info().
		Dur("interval", interval).
		Msg("Starting alert refresh loop")

	// Do an initial refresh immediately.
	{
		rctx, rcancel := context.WithTimeout(ctx, 15*time.Second)
		if err := am.Refresh(rctx); err != nil {
			am.logger.Warn().Err(err).Msg("Initial alert refresh failed - will retry on next interval")
		}
		rcancel()
	}

	for {
		select {
		case <-ticker.C:
			rctx, rcancel := context.WithTimeout(ctx, 15*time.Second)
			if err := am.Refresh(rctx); err != nil {
				am.logger.Warn().Err(err).Msg("Alert refresh failed - retaining previous alerts")
			}
			rcancel()
		case <-ctx.Done():
			am.logger.Info().Msg("Alert refresh loop stopped")
			return
		}
	}
}

// fetchAlerts calls the Alertmanager v2 API to retrieve all active alerts.
//
// API endpoint: GET /api/v2/alerts?active=true
func (am *AlertManager) fetchAlerts(ctx context.Context) ([]Alert, error) {
	ctx, cancel := context.WithTimeout(ctx, alertFetchTimeout)
	defer cancel()

	baseURL, client, err := am.endpoint(ctx)
	if err != nil {
		return nil, fmt.Errorf("finding alertmanager: %w", err)
	}
	if baseURL == "" {
		return nil, errNoAlertmanager
	}

	url := strings.TrimRight(baseURL, "/") + alertmanagerAlertsPath
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("creating alertmanager request: %w", err)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetching alerts from alertmanager: %w", err)
	}
	defer func() {
		// Fully drain the body before closing to allow TCP connection reuse.
		_, _ = io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("alertmanager returned HTTP %d", resp.StatusCode)
	}

	// The v2 alerts API returns a JSON array of alert objects.
	body, err := io.ReadAll(io.LimitReader(resp.Body, alertResponseBodyLimit))
	if err != nil {
		return nil, fmt.Errorf("reading alertmanager response: %w", err)
	}

	// alertmanagerV2Alert mirrors the Alertmanager v2 API alert structure.
	type alertmanagerV2Alert struct {
		Labels      map[string]string `json:"labels"`
		Annotations map[string]string `json:"annotations"`
		StartsAt    time.Time         `json:"startsAt"`
		EndsAt      time.Time         `json:"endsAt"`
		Fingerprint string            `json:"fingerprint"`
		Status      struct {
			State string `json:"state"`
		} `json:"status"`
	}

	var raw []alertmanagerV2Alert
	if err := json.Unmarshal(body, &raw); err != nil {
		return nil, fmt.Errorf("decoding alertmanager response: %w", err)
	}

	// Convert to our Alert model, filtering to only "active" (firing) alerts.
	alerts := make([]Alert, 0, len(raw))
	for _, r := range raw {
		if strings.EqualFold(r.Status.State, "suppressed") {
			continue // Skip silenced/inhibited alerts.
		}

		alerts = append(alerts, Alert{
			Name:        r.Labels["alertname"],
			Severity:    parseSeverity(r.Labels["severity"]),
			Namespace:   r.Labels["namespace"],
			Pod:         r.Labels["pod"],
			Message:     firstNonEmpty(r.Annotations["message"], r.Annotations["summary"], r.Annotations["description"]),
			FiringSince: r.StartsAt,
			Labels:      r.Labels,
			Annotations: r.Annotations,
			Fingerprint: r.Fingerprint,
		})
	}

	return alerts, nil
}

// parseSeverity converts a string label value to an AlertSeverity constant.
func parseSeverity(s string) AlertSeverity {
	switch strings.ToLower(s) {
	case "critical":
		return SeverityCritical
	case "warning":
		return SeverityWarning
	default:
		return SeverityInfo
	}
}

// severityRank returns a numeric rank for sorting (lower = more severe).
func severityRank(s AlertSeverity) int {
	switch s {
	case SeverityCritical:
		return 0
	case SeverityWarning:
		return 1
	default:
		return 2
	}
}

// firstNonEmpty returns the first non-empty string from the arguments.
func firstNonEmpty(ss ...string) string {
	for _, s := range ss {
		if s != "" {
			return s
		}
	}
	return ""
}
