// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
)

// Circuit breaker for Kubernetes API server connectivity.
//
// When the API server goes offline, every subsystem (search engine, resource
// watchers, RBAC refresh, discovery) independently hammers the API with
// retries, creating a thundering herd that slows recovery and floods the logs.
//
// The CircuitBreaker is a shared, lock-free health signal that all
// subsystems consult before issuing requests. It has two states:
//
//   - Closed (healthy): all subsystems proceed normally.
//   - Open (unhealthy): subsystems back off, and wait on WaitForRecovery or
//     poll IsHealthy.
//
// The cluster health check in main.go records each result (RecordSuccess,
// RecordFailure), and a kubeconfig change records a success once the new
// cluster answers. The other subsystems only read the state.

// CircuitState represents the current state of the circuit breaker.
type CircuitState int32

const (
	// CircuitClosed means the API server is reachable. Normal operations.
	CircuitClosed CircuitState = 0

	// CircuitOpen means the API server is unreachable. Subsystems should back off.
	CircuitOpen CircuitState = 1
)

// circuitOpenAfter is how many health checks in a row must fail for the
// circuit to open: one slow answer doesn't pause every watch.
const circuitOpenAfter = 3

// CircuitBreaker acts as a shared cluster-health signal for coordinating
// retry behavior across all KubeGlass subsystems.
//
// Thread safety: All methods are safe for concurrent use. The hot path
// (IsHealthy) uses atomic loads with zero contention.
type CircuitBreaker struct {
	// state is the current circuit state. Accessed atomically.
	state atomic.Int32

	// mu protects recovery channel creation/closing.
	mu sync.Mutex

	// recoveryCh is closed when the circuit transitions from open -> closed,
	// waking all goroutines blocked in WaitForRecovery. A new channel is
	// created on each open -> closed transition.
	recoveryCh chan struct{}

	// consecutiveFailures counts health-check failures for backoff calculation.
	consecutiveFailures atomic.Int32

	// lastStateChange records when the circuit last changed state, for logging.
	lastStateChange atomic.Int64 // UnixNano

	// lastCheck is when the last health check reported, and failingSince
	// when the failures in a row began (0 while the last one passed).
	lastCheck    atomic.Int64 // UnixNano
	failingSince atomic.Int64 // UnixNano

	// logger is dedicated to circuit breaker events.
	logger zerolog.Logger

	// logMu + lastLogTime throttle repeated "circuit open" log messages.
	logMu       sync.Mutex
	lastLogTime time.Time
}

// NewCircuitBreaker returns a breaker in the closed (healthy) state.
func NewCircuitBreaker() *CircuitBreaker {
	cb := &CircuitBreaker{
		recoveryCh: make(chan struct{}),
		logger:     log.With().Str("component", "circuit-breaker").Logger(),
	}
	cb.lastStateChange.Store(time.Now().UnixNano())
	return cb
}

// IsHealthy returns true when the API server is believed to be reachable.
// This is the hot-path check that subsystems call before issuing requests.
// Zero allocations, zero contention (atomic load).
func (cb *CircuitBreaker) IsHealthy() bool {
	return CircuitState(cb.state.Load()) == CircuitClosed
}

// State returns the current circuit state.
func (cb *CircuitBreaker) State() CircuitState {
	return CircuitState(cb.state.Load())
}

// ConsecutiveFailures returns how many probes have failed in a row, for
// callers that back off gradually.
func (cb *CircuitBreaker) ConsecutiveFailures() int {
	return int(cb.consecutiveFailures.Load())
}

// LastCheck returns when the last health check reported, or the zero time
// before the first.
func (cb *CircuitBreaker) LastCheck() time.Time {
	return unixNano(cb.lastCheck.Load())
}

// FailingSince returns when the health checks began to fail, or the zero
// time while the last one passed. The circuit opens only after
// circuitOpenAfter of them, so this says so sooner.
func (cb *CircuitBreaker) FailingSince() time.Time {
	return unixNano(cb.failingSince.Load())
}

func unixNano(n int64) time.Time {
	if n == 0 {
		return time.Time{}
	}
	return time.Unix(0, n)
}

// RecordSuccess signals that a health probe succeeded. If the circuit was
// open, it transitions to closed and wakes all waiting goroutines.
func (cb *CircuitBreaker) RecordSuccess() {
	cb.lastCheck.Store(time.Now().UnixNano())
	cb.failingSince.Store(0)
	cb.consecutiveFailures.Store(0)

	if CircuitState(cb.state.Load()) == CircuitClosed {
		return // Already healthy - nothing to do.
	}

	cb.mu.Lock()
	defer cb.mu.Unlock()

	// Double-check under lock to avoid double-close.
	if CircuitState(cb.state.Load()) == CircuitOpen {
		cb.state.Store(int32(CircuitClosed))
		cb.lastStateChange.Store(time.Now().UnixNano())

		// Wake all goroutines waiting for recovery.
		close(cb.recoveryCh)
		// Prepare a fresh channel for the next outage.
		cb.recoveryCh = make(chan struct{})

		cb.logger.Info().Msg("circuit closed - cluster connectivity restored")
	}
}

// RecordFailure signals that a health probe failed. The circuit opens at
// the circuitOpenAfter-th failure in a row; later ones increment the
// counter.
func (cb *CircuitBreaker) RecordFailure() {
	now := time.Now().UnixNano()
	cb.lastCheck.Store(now)
	cb.failingSince.CompareAndSwap(0, now)
	failures := cb.consecutiveFailures.Add(1)

	if CircuitState(cb.state.Load()) == CircuitOpen {
		// Already open - just throttle-log periodically.
		cb.throttledLog(failures)
		return
	}
	if failures < circuitOpenAfter {
		return
	}

	cb.mu.Lock()
	defer cb.mu.Unlock()

	if CircuitState(cb.state.Load()) == CircuitClosed {
		cb.state.Store(int32(CircuitOpen))
		cb.lastStateChange.Store(time.Now().UnixNano())
		cb.logger.Warn().
			Int("consecutive_failures", int(failures)).
			Msg("circuit opened - cluster unreachable, subsystems will back off")
	}
}

// WaitForRecovery returns a channel that is closed when the circuit
// transitions from open -> closed. Subsystems can select on this channel
// alongside their context cancellation to sleep efficiently during outages:
//
//	if !cb.IsHealthy() {
//	    select {
//	    case <-ctx.Done():
//	        return
//	    case <-cb.WaitForRecovery():
//	    }
//	}
//
// A circuit that is closed already gives a closed channel: it recovered
// after the caller saw it open and before it asked, and the channel it
// would have waited on is the next outage's, which left log streams and
// watches waiting through a recovery until the cluster failed again.
func (cb *CircuitBreaker) WaitForRecovery() <-chan struct{} {
	cb.mu.Lock()
	defer cb.mu.Unlock()
	if CircuitState(cb.state.Load()) == CircuitClosed {
		return recovered
	}
	return cb.recoveryCh
}

// recovered is a closed channel, for a wait on a circuit that is closed.
var recovered = func() chan struct{} {
	ch := make(chan struct{})
	close(ch)
	return ch
}()

// BackoffDuration returns a graduated backoff duration based on the number
// of consecutive failures. Subsystems can use this instead of implementing
// their own backoff logic.
//
// Schedule: 2s, 4s, 8s, 16s, 30s (capped).
func (cb *CircuitBreaker) BackoffDuration() time.Duration {
	failures := cb.consecutiveFailures.Load()
	if failures <= 0 {
		return 2 * time.Second
	}

	backoff := 2 * time.Second
	for i := int32(1); i < failures && backoff < 30*time.Second; i++ {
		backoff *= 2
	}
	if backoff > 30*time.Second {
		backoff = 30 * time.Second
	}
	return backoff
}

// throttledLog emits a log message at most once per 30 seconds while the
// circuit is open, preventing log flooding during sustained outages.
func (cb *CircuitBreaker) throttledLog(failures int32) {
	cb.logMu.Lock()
	defer cb.logMu.Unlock()

	now := time.Now()
	if now.Sub(cb.lastLogTime) < 30*time.Second {
		return
	}
	cb.lastLogTime = now

	openSince := time.Unix(0, cb.lastStateChange.Load())
	cb.logger.Warn().
		Int("consecutive_failures", int(failures)).
		Dur("open_for", now.Sub(openSince)).
		Msg("circuit still open - cluster unreachable")
}
