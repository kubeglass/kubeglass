// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package alert

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Manager implements the drift.Notifier interface and dispatches alerts
// to its channels.
type Manager struct {
	channels func() []Channel // read for every alert so settings changes apply
	logger   zerolog.Logger

	// Async dispatch queue.
	queue  chan store.AlertRecord
	wg     sync.WaitGroup
	cancel context.CancelFunc

	// Deduplication: suppress identical alerts within a rolling window
	// to prevent alert storms from a single scan producing hundreds of
	// identical findings.
	dedupMu     sync.Mutex
	dedupRecent map[string]time.Time // key=title|clusters, value=last seen
	dedupWindow time.Duration
}

// ManagerConfig holds options for constructing a Manager.
type ManagerConfig struct {
	// QueueSize is the buffered channel size for async dispatch.
	// Default: 100.
	QueueSize int

	// Workers is the number of goroutines processing the dispatch queue.
	// Default: 2.
	Workers int
	// DedupWindow is the time window within which duplicate alerts (same
	// title + clusters) are suppressed. Default: 5 minutes.
	DedupWindow time.Duration
}

// DefaultManagerConfig returns sensible defaults.
func DefaultManagerConfig() ManagerConfig {
	return ManagerConfig{
		QueueSize:   100,
		Workers:     2,
		DedupWindow: 5 * time.Minute,
	}
}

// NewManager constructs a Manager and starts its background workers.
// channels is called for every alert; nil means no channels.
func NewManager(channels func() []Channel, cfg ManagerConfig) *Manager {
	if channels == nil {
		channels = func() []Channel { return nil }
	}
	logger := log.With().Str("component", "alert-manager").Logger()

	if cfg.QueueSize <= 0 {
		cfg.QueueSize = 100
	}
	if cfg.Workers <= 0 {
		cfg.Workers = 2
	}
	if cfg.DedupWindow <= 0 {
		cfg.DedupWindow = 5 * time.Minute
	}

	ctx, cancel := context.WithCancel(context.Background())

	m := &Manager{
		channels:    channels,
		logger:      logger,
		queue:       make(chan store.AlertRecord, cfg.QueueSize),
		cancel:      cancel,
		dedupRecent: make(map[string]time.Time),
		dedupWindow: cfg.DedupWindow,
	}

	for i := 0; i < cfg.Workers; i++ {
		m.wg.Add(1)
		util.SafeGoNamed("alert-worker-"+fmt.Sprintf("%d", i), func() {
			m.worker(ctx, i)
		})
	}

	// Periodic cleanup of stale dedup entries to prevent unbounded memory
	// growth in long-running deployments with high alert churn.
	util.SafeGoNamed("alert-dedup-cleanup", func() {
		ticker := time.NewTicker(m.dedupWindow)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				m.cleanupDedupEntries()
			}
		}
	})

	logger.Info().
		Int("workers", cfg.Workers).
		Msg("Alert manager started")

	return m
}

// Notify enqueues an alert for async dispatch. It satisfies drift.Notifier.
// If the queue is full, the alert is dropped and an error returned.
func (m *Manager) Notify(_ context.Context, alert store.AlertRecord) error {
	if alert.ID == "" {
		alert.ID = uuid.New().String()
	}
	if alert.Timestamp.IsZero() {
		alert.Timestamp = time.Now().UTC()
	}

	// Deduplication: skip if we've seen an identical alert (same title +
	// same clusters) within the dedup window. This prevents alert storms
	// when a single drift scan produces hundreds of identical findings.
	dedupKey := alert.Title + "|" + strings.Join(alert.Clusters, ",")
	m.dedupMu.Lock()
	if lastSeen, ok := m.dedupRecent[dedupKey]; ok && time.Since(lastSeen) < m.dedupWindow {
		m.dedupMu.Unlock()
		metrics.AlertsDedupedTotal.Inc()
		m.logger.Debug().
			Str("title", alert.Title).
			Msg("Suppressed duplicate alert within dedup window")
		return nil
	}
	m.dedupRecent[dedupKey] = time.Now()
	m.dedupMu.Unlock()

	select {
	case m.queue <- alert:
		return nil
	default:
		metrics.AlertQueueFullTotal.Inc()
		m.logger.Error().
			Str("title", alert.Title).
			Msg("Alert queue full - alert dropped")
		return fmt.Errorf("alert queue full, dropped %q", alert.Title)
	}
}

// Close drains the queue and stops background workers.
func (m *Manager) Close() {
	m.cancel()
	close(m.queue)
	m.wg.Wait()
	m.logger.Info().Msg("Alert manager stopped")
}

// cleanupDedupEntries removes stale entries from the dedup map that are
// older than the dedup window, preventing unbounded memory growth.
func (m *Manager) cleanupDedupEntries() {
	m.dedupMu.Lock()
	defer m.dedupMu.Unlock()

	now := time.Now()
	for key, lastSeen := range m.dedupRecent {
		if now.Sub(lastSeen) >= m.dedupWindow {
			delete(m.dedupRecent, key)
		}
	}
}

// worker processes alerts from the queue.
func (m *Manager) worker(ctx context.Context, id int) {
	defer m.wg.Done()

	for alert := range m.queue {
		if ctx.Err() != nil {
			return
		}

		// Persist the alert to the store.
		// Convert to channel payload.
		payload := Payload{
			ID:        alert.ID,
			Timestamp: alert.Timestamp,
			Severity:  alert.Severity,
			Type:      alert.Type,
			Title:     alert.Title,
			Message:   alert.Message,
			Clusters:  alert.Clusters,
			Resource:  alert.Resource,
			PolicyRef: alert.PolicyRef,
		}

		// Dispatch to all channels.
		for _, ch := range m.channels() {
			sendCtx, sendCancel := context.WithTimeout(ctx, 15*time.Second)
			if err := ch.Send(sendCtx, payload); err != nil {
				m.logger.Warn().
					Err(err).
					Str("channel", ch.Name()).
					Str("alertID", alert.ID).
					Int("worker", id).
					Msg("Channel send failed")
			} else {
				metrics.AlertsSentTotal.WithLabelValues(ch.Name()).Inc()
			}
			sendCancel()
		}
	}
}
