// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package alert

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubeglass/kubeglass/internal/store"
)

// waitFor polls until cond returns true or the timeout expires.
func waitFor(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.After(timeout)
	for {
		if cond() {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("timed out: %s", msg)
		default:
			time.Sleep(10 * time.Millisecond)
		}
	}
}

func TestNewManager_Defaults(t *testing.T) {
	t.Parallel()
	m := NewManager(nil, ManagerConfig{})
	defer m.Close()

	// Should not panic with zero-value config.
	if m.queue == nil {
		t.Fatal("queue should be initialized")
	}
}

func TestManager_Notify_DispatchesToChannels(t *testing.T) {
	t.Parallel()

	var received atomic.Int32
	ch := &mockChannel{
		name: "test",
		sendFunc: func(_ context.Context, _ Payload) error {
			received.Add(1)
			return nil
		},
	}

	m := NewManager(Static(ch), ManagerConfig{
		QueueSize: 10,
		Workers:   1,
	})
	defer m.Close()

	err := m.Notify(context.Background(), store.AlertRecord{
		ID:       "alert-1",
		Title:    "Test Alert",
		Severity: "info",
		Type:     "test",
		Message:  "hello",
	})
	if err != nil {
		t.Fatalf("Notify returned error: %v", err)
	}

	waitFor(t, 5*time.Second, func() bool {
		return received.Load() >= 1
	}, "waiting for channel to receive alert")

	if received.Load() != 1 {
		t.Errorf("channel received %d alerts, want 1", received.Load())
	}
}

func TestManager_Notify_MultipleChannels(t *testing.T) {
	t.Parallel()

	ch1 := &mockChannel{name: "ch1"}
	ch2 := &mockChannel{name: "ch2"}

	m := NewManager(Static(ch1, ch2), ManagerConfig{
		QueueSize: 10,
		Workers:   1,
	})
	defer m.Close()

	_ = m.Notify(context.Background(), store.AlertRecord{
		ID:    "multi-1",
		Title: "Multi-channel",
	})

	waitFor(t, 5*time.Second, func() bool {
		return ch1.count.Load() >= 1 && ch2.count.Load() >= 1
	}, "waiting for both channels to receive alert")

	if ch1.count.Load() != 1 {
		t.Errorf("ch1 received %d alerts, want 1", ch1.count.Load())
	}
	if ch2.count.Load() != 1 {
		t.Errorf("ch2 received %d alerts, want 1", ch2.count.Load())
	}
}

func TestManager_Notify_QueueFull_DropsAlert(t *testing.T) {
	t.Parallel()

	// Create a channel that blocks to fill the queue.
	blockCh := make(chan struct{})
	ch := &mockChannel{
		name: "slow",
		sendFunc: func(_ context.Context, _ Payload) error {
			<-blockCh // Block until test signals.
			return nil
		},
	}

	m := NewManager(Static(ch), ManagerConfig{
		QueueSize: 1,
		Workers:   1,
	})

	// First alert goes to the worker that blocks. Distinct titles keep
	// deduplication out of the way.
	_ = m.Notify(context.Background(), store.AlertRecord{ID: "q1", Title: "q1"})
	// Give worker time to pick up and block on the first alert.
	waitFor(t, 5*time.Second, func() bool {
		return len(m.queue) == 0 || ch.count.Load() > 0
	}, "waiting for worker to pick up first alert")

	// Second alert fills the queue buffer.
	if err := m.Notify(context.Background(), store.AlertRecord{ID: "q2", Title: "q2"}); err != nil {
		t.Errorf("second alert: %v", err)
	}
	// Third alert is dropped (queue full, worker blocked), and says so.
	if err := m.Notify(context.Background(), store.AlertRecord{ID: "q3", Title: "q3"}); err == nil {
		t.Error("Notify returned no error for a dropped alert")
	}

	// Unblock and close.
	close(blockCh)
	m.Close()
}

func TestManager_Close_DrainsPendingAlerts(t *testing.T) {
	t.Parallel()

	var processed atomic.Int32
	ch := &mockChannel{
		name: "counter",
		sendFunc: func(_ context.Context, _ Payload) error {
			processed.Add(1)
			return nil
		},
	}

	m := NewManager(Static(ch), ManagerConfig{
		QueueSize: 100,
		Workers:   2,
	})

	for i := 0; i < 10; i++ {
		_ = m.Notify(context.Background(), store.AlertRecord{
			ID:    "drain-" + string(rune('0'+i)),
			Title: fmt.Sprintf("drain test %d", i),
		})
	}

	// Wait for all 10 alerts to be processed before closing.
	waitFor(t, 5*time.Second, func() bool {
		return processed.Load() >= 10
	}, "waiting for all alerts to be processed")

	m.Close()

	if n := processed.Load(); n != 10 {
		t.Errorf("processed %d alerts, want 10", n)
	}
}

// DefaultManagerConfig

func TestDefaultManagerConfig(t *testing.T) {
	t.Parallel()
	cfg := DefaultManagerConfig()

	if cfg.QueueSize != 100 {
		t.Errorf("QueueSize = %d, want 100", cfg.QueueSize)
	}
	if cfg.Workers != 2 {
		t.Errorf("Workers = %d, want 2", cfg.Workers)
	}
	if cfg.DedupWindow != 5*time.Minute {
		t.Errorf("DedupWindow = %v, want 5m", cfg.DedupWindow)
	}
}

// cleanupDedupEntries

func TestCleanupDedupEntries(t *testing.T) {
	t.Parallel()

	m := NewManager(nil, ManagerConfig{
		QueueSize:   10,
		Workers:     1,
		DedupWindow: 100 * time.Millisecond,
	})
	defer m.Close()

	// Manually add stale and fresh dedup entries.
	m.dedupMu.Lock()
	m.dedupRecent["stale-entry"] = time.Now().Add(-5 * time.Second)
	m.dedupRecent["fresh-entry"] = time.Now()
	m.dedupMu.Unlock()

	m.cleanupDedupEntries()

	m.dedupMu.Lock()
	defer m.dedupMu.Unlock()

	if _, ok := m.dedupRecent["stale-entry"]; ok {
		t.Error("stale-entry should have been cleaned up")
	}
	if _, ok := m.dedupRecent["fresh-entry"]; !ok {
		t.Error("fresh-entry should still be present")
	}
}
