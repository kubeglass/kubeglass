// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"sync"
	"testing"
	"time"
)

func TestCircuitBreaker_StartsHealthy(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()
	if !cb.IsHealthy() {
		t.Fatal("circuit breaker should start in healthy (closed) state")
	}
	if cb.State() != CircuitClosed {
		t.Fatalf("expected CircuitClosed, got %d", cb.State())
	}
}

// One failed health check, a slow answer say, doesn't pause every watch:
// the circuit opens after three in a row.
func TestCircuitBreaker_OpensAfterThreeFailures(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	cb.RecordFailure()
	cb.RecordFailure()
	if !cb.IsHealthy() {
		t.Fatal("circuit breaker should stay closed after 2 failures")
	}
	cb.RecordSuccess()
	cb.RecordFailure()
	cb.RecordFailure()
	if !cb.IsHealthy() {
		t.Fatal("a success should start the count again")
	}
	cb.RecordFailure()

	if cb.IsHealthy() {
		t.Fatal("circuit breaker should be unhealthy after 3 failures in a row")
	}
	if cb.State() != CircuitOpen {
		t.Fatalf("expected CircuitOpen, got %d", cb.State())
	}
	if cb.ConsecutiveFailures() != 3 {
		t.Fatalf("expected 3 consecutive failures, got %d", cb.ConsecutiveFailures())
	}
}

// openBreaker records failures until the circuit opens.
func openBreaker(cb *CircuitBreaker) {
	for range circuitOpenAfter {
		cb.RecordFailure()
	}
}

func TestCircuitBreaker_ClosesOnSuccess(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	cb.RecordFailure()
	cb.RecordFailure()
	cb.RecordSuccess()

	if !cb.IsHealthy() {
		t.Fatal("circuit breaker should be healthy after success")
	}
	if cb.ConsecutiveFailures() != 0 {
		t.Fatalf("expected 0 consecutive failures, got %d", cb.ConsecutiveFailures())
	}
}

func TestCircuitBreaker_WaitForRecovery(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	openBreaker(cb)

	// WaitForRecovery should unblock when success is recorded.
	done := make(chan struct{})
	go func() {
		<-cb.WaitForRecovery()
		close(done)
	}()

	// Give a moment, should not be done yet.
	select {
	case <-done:
		t.Fatal("WaitForRecovery should not have returned before RecordSuccess")
	case <-time.After(50 * time.Millisecond):
		// Expected - still waiting.
	}

	cb.RecordSuccess()

	select {
	case <-done:
		// Expected - recovery signaled.
	case <-time.After(1 * time.Second):
		t.Fatal("WaitForRecovery did not return after RecordSuccess")
	}
}

// A log stream or a watch saw the circuit open and then asked for the
// channel to wait on. If the circuit closed in between, the channel was the
// next outage's, and the wait went on through the recovery.
func TestCircuitBreaker_WaitForRecoveryAfterTheRecoveryReturnsAtOnce(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()
	openBreaker(cb)
	if cb.IsHealthy() {
		t.Fatal("the circuit should be open")
	}
	cb.RecordSuccess() // between the caller's IsHealthy and its WaitForRecovery
	select {
	case <-cb.WaitForRecovery():
	default:
		t.Fatal("WaitForRecovery waits on a circuit that is closed already")
	}

	// The next outage waits again, and its recovery ends the wait.
	openBreaker(cb)
	ch := cb.WaitForRecovery()
	select {
	case <-ch:
		t.Fatal("WaitForRecovery returned during an outage")
	default:
	}
	cb.RecordSuccess()
	select {
	case <-ch:
	default:
		t.Fatal("the recovery didn't close the outage's channel")
	}
}

func TestCircuitBreaker_BackoffDuration(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	// No failures = base 2s.
	if d := cb.BackoffDuration(); d != 2*time.Second {
		t.Fatalf("expected 2s backoff with no failures, got %v", d)
	}

	// 1 failure = 2s (base).
	cb.RecordFailure()
	if d := cb.BackoffDuration(); d != 2*time.Second {
		t.Fatalf("expected 2s backoff with 1 failure, got %v", d)
	}

	// 2 failures = 4s.
	cb.RecordFailure()
	if d := cb.BackoffDuration(); d != 4*time.Second {
		t.Fatalf("expected 4s backoff with 2 failures, got %v", d)
	}

	// Many failures should cap at 30s.
	for i := 0; i < 20; i++ {
		cb.RecordFailure()
	}
	if d := cb.BackoffDuration(); d != 30*time.Second {
		t.Fatalf("expected 30s cap, got %v", d)
	}
}

func TestCircuitBreaker_ConcurrentAccess(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	var wg sync.WaitGroup
	const goroutines = 100

	// Half record failures, half check health.
	wg.Add(goroutines)
	for i := 0; i < goroutines; i++ {
		go func(n int) {
			defer wg.Done()
			if n%2 == 0 {
				cb.RecordFailure()
			} else {
				_ = cb.IsHealthy()
				_ = cb.ConsecutiveFailures()
				_ = cb.BackoffDuration()
			}
		}(i)
	}
	wg.Wait()

	// Now recover.
	cb.RecordSuccess()
	if !cb.IsHealthy() {
		t.Fatal("circuit breaker should be healthy after success")
	}
}

func TestCircuitBreaker_MultipleRecoveryCycles(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	for cycle := 0; cycle < 3; cycle++ {
		openBreaker(cb)
		if cb.IsHealthy() {
			t.Fatalf("cycle %d: should be unhealthy", cycle)
		}

		// Get recovery channel before recovering.
		ch := cb.WaitForRecovery()
		cb.RecordSuccess()

		// Channel should be closed.
		select {
		case <-ch:
			// OK.
		default:
			t.Fatalf("cycle %d: recovery channel not closed", cycle)
		}

		if !cb.IsHealthy() {
			t.Fatalf("cycle %d: should be healthy after success", cycle)
		}
	}
}

func TestCircuitBreaker_SuccessWhileAlreadyHealthy(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker()

	// RecordSuccess on already-healthy breaker should be a no-op.
	cb.RecordSuccess()
	if !cb.IsHealthy() {
		t.Fatal("should still be healthy")
	}
}
