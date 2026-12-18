// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// The ring buffer retains the most recent N audit events in memory for
// display in the KubeGlass dashboard. It is NOT a replacement for external
// log aggregation - it provides a lightweight, zero-dependency "recent
// activity" view for operators who do not have Loki/ELK deployed.
//
//   - Fixed-size ring buffer (default 500 events) to bound memory usage.
//   - sync.RWMutex for concurrent reads from the HTTP handler and
//     concurrent writes from the audit middleware.
//   - Each stored event carries a monotonically increasing sequence ID
//     so the frontend can detect gaps and request incremental updates.
//   - Events are stored as value types (no pointers) to avoid GC pressure
//     from thousands of small heap allocations.
package audit

import (
	"sync"
	"sync/atomic"
	"time"
)

// DefaultRingSize is the default maximum number of audit events retained
// in the in-memory ring buffer.
const DefaultRingSize = 5000

// StoredEvent is a timestamped audit event with a sequence ID for
// incremental retrieval by the frontend.
type StoredEvent struct {
	// Seq is a monotonically increasing sequence number assigned on insert.
	Seq uint64 `json:"seq"`

	// Timestamp is the wall-clock time the event was recorded.
	Timestamp time.Time `json:"timestamp"`

	// Embed the core audit event fields.
	Event
}

// Ring is a fixed-size, thread-safe ring buffer of recent audit events.
type Ring struct {
	mu      sync.RWMutex
	buf     []StoredEvent
	head    int // next write position
	full    bool
	nextSeq atomic.Uint64
	// started is when the ring was made: when KubeGlass started, and its
	// sequence numbers with it.
	started time.Time
}

// NewRing allocates a ring buffer that retains up to `size` events.
// If size <= 0, DefaultRingSize is used.
func NewRing(size int) *Ring {
	if size <= 0 {
		size = DefaultRingSize
	}
	return &Ring{
		buf:     make([]StoredEvent, size),
		started: time.Now(),
	}
}

// Started is when the ring was made. A ring made later, after KubeGlass
// started again, numbers its events from 1 again: a reader that holds
// events tells the two apart by it.
func (r *Ring) Started() time.Time {
	return r.started
}

// Push appends an event to the ring buffer, overwriting the oldest event
// when the buffer is full, and returns it as the ring keeps it.
func (r *Ring) Push(e Event) StoredEvent {
	seq := r.nextSeq.Add(1)
	se := StoredEvent{
		Seq:       seq,
		Timestamp: time.Now(),
		Event:     e,
	}

	r.mu.Lock()
	r.buf[r.head] = se
	r.head = (r.head + 1) % len(r.buf)
	if r.head == 0 && !r.full {
		r.full = true
	}
	r.mu.Unlock()
	return se
}

// Recent returns up to `n` most recent events, ordered oldest-first.
// If n <= 0, all buffered events are returned.
func (r *Ring) Recent(n int) []StoredEvent {
	r.mu.RLock()
	defer r.mu.RUnlock()

	count := r.count()
	if count == 0 {
		return nil
	}
	if n <= 0 || n > count {
		n = count
	}

	result := make([]StoredEvent, n)
	// Start reading from (head - n) wrapped around.
	start := (r.head - n + len(r.buf)) % len(r.buf)
	for i := 0; i < n; i++ {
		result[i] = r.buf[(start+i)%len(r.buf)]
	}
	return result
}

// Since returns all events with a sequence number strictly greater than
// `afterSeq`, ordered oldest-first. Used for incremental polling.
func (r *Ring) Since(afterSeq uint64) []StoredEvent {
	all := r.Recent(0)
	// Binary-search or linear scan - for 500 items, linear is fine.
	for i, e := range all {
		if e.Seq > afterSeq {
			return all[i:]
		}
	}
	return nil
}

// count returns the number of events currently in the buffer (caller must
// hold at least a read lock).
func (r *Ring) count() int {
	if r.full {
		return len(r.buf)
	}
	return r.head
}

// Len returns the current number of events in the buffer.
func (r *Ring) Len() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.count()
}
