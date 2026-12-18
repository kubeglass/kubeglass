// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"sync"
	"testing"
)

func TestNewRing_DefaultSize(t *testing.T) {
	t.Parallel()
	r := NewRing(0)
	if r.Len() != 0 {
		t.Fatalf("new ring Len() = %d, want 0", r.Len())
	}
	// Buffer should be DefaultRingSize.
	if len(r.buf) != DefaultRingSize {
		t.Fatalf("buffer size = %d, want %d", len(r.buf), DefaultRingSize)
	}
}

func TestNewRing_NegativeSize(t *testing.T) {
	t.Parallel()
	r := NewRing(-5)
	if len(r.buf) != DefaultRingSize {
		t.Fatalf("buffer size = %d, want %d", len(r.buf), DefaultRingSize)
	}
}

func TestNewRing_CustomSize(t *testing.T) {
	t.Parallel()
	r := NewRing(10)
	if len(r.buf) != 10 {
		t.Fatalf("buffer size = %d, want 10", len(r.buf))
	}
}

func TestRing_Push_And_Recent(t *testing.T) {
	t.Parallel()
	r := NewRing(5)

	for i := 0; i < 3; i++ {
		r.Push(Event{Action: Action("action-" + string(rune('a'+i)))})
	}

	if r.Len() != 3 {
		t.Fatalf("Len() = %d, want 3", r.Len())
	}

	events := r.Recent(0)
	if len(events) != 3 {
		t.Fatalf("Recent(0) returned %d events, want 3", len(events))
	}
	// Oldest first.
	if events[0].Action != "action-a" {
		t.Errorf("first event action = %q, want %q", events[0].Action, "action-a")
	}
	if events[2].Action != "action-c" {
		t.Errorf("last event action = %q, want %q", events[2].Action, "action-c")
	}
}

func TestRing_Recent_LimitedN(t *testing.T) {
	t.Parallel()
	r := NewRing(5)
	for i := 0; i < 5; i++ {
		r.Push(Event{Name: "event"})
	}

	events := r.Recent(2)
	if len(events) != 2 {
		t.Fatalf("Recent(2) returned %d events, want 2", len(events))
	}
	// Should be the two most recent.
	if events[0].Seq != 4 {
		t.Errorf("first event seq = %d, want 4", events[0].Seq)
	}
	if events[1].Seq != 5 {
		t.Errorf("second event seq = %d, want 5", events[1].Seq)
	}
}

func TestRing_Wraps_Around(t *testing.T) {
	t.Parallel()
	r := NewRing(3)

	// Push 5 events into a ring of size 3 - first two should be overwritten.
	for i := 0; i < 5; i++ {
		r.Push(Event{Name: string(rune('A' + i))})
	}

	if r.Len() != 3 {
		t.Fatalf("Len() = %d, want 3", r.Len())
	}

	events := r.Recent(0)
	if len(events) != 3 {
		t.Fatalf("got %d events, want 3", len(events))
	}
	// Should contain C, D, E (oldest first).
	if events[0].Name != "C" {
		t.Errorf("oldest event = %q, want %q", events[0].Name, "C")
	}
	if events[2].Name != "E" {
		t.Errorf("newest event = %q, want %q", events[2].Name, "E")
	}
}

func TestRing_Recent_Empty(t *testing.T) {
	t.Parallel()
	r := NewRing(5)

	events := r.Recent(0)
	if events != nil {
		t.Fatalf("Recent on empty ring should return nil, got %v", events)
	}
}

func TestRing_Recent_N_Greater_Than_Count(t *testing.T) {
	t.Parallel()
	r := NewRing(10)
	r.Push(Event{Name: "only"})

	events := r.Recent(50)
	if len(events) != 1 {
		t.Fatalf("Recent(50) on 1-element ring returned %d events, want 1", len(events))
	}
}

func TestRing_Since(t *testing.T) {
	t.Parallel()
	r := NewRing(10)
	for i := 0; i < 5; i++ {
		r.Push(Event{Name: string(rune('a' + i))})
	}

	// Since seq 3 -> should return seq 4, 5.
	events := r.Since(3)
	if len(events) != 2 {
		t.Fatalf("Since(3) returned %d events, want 2", len(events))
	}
	if events[0].Seq != 4 {
		t.Errorf("first seq = %d, want 4", events[0].Seq)
	}
	if events[1].Seq != 5 {
		t.Errorf("second seq = %d, want 5", events[1].Seq)
	}
}

func TestRing_Since_NoMatch(t *testing.T) {
	t.Parallel()
	r := NewRing(5)
	for i := 0; i < 3; i++ {
		r.Push(Event{})
	}

	// Request events after the latest sequence.
	events := r.Since(100)
	if events != nil {
		t.Fatalf("Since(100) should return nil, got %d events", len(events))
	}
}

func TestRing_Since_Zero_ReturnsAll(t *testing.T) {
	t.Parallel()
	r := NewRing(5)
	for i := 0; i < 3; i++ {
		r.Push(Event{})
	}

	// Seq numbers start at 1, so Since(0) should return everything.
	events := r.Since(0)
	if len(events) != 3 {
		t.Fatalf("Since(0) returned %d events, want 3", len(events))
	}
}

func TestRing_Sequence_Monotonic(t *testing.T) {
	t.Parallel()
	r := NewRing(3)

	for i := 0; i < 10; i++ {
		r.Push(Event{})
	}

	events := r.Recent(0)
	for i := 1; i < len(events); i++ {
		if events[i].Seq <= events[i-1].Seq {
			t.Errorf("non-monotonic sequence: events[%d].Seq=%d <= events[%d].Seq=%d",
				i, events[i].Seq, i-1, events[i-1].Seq)
		}
	}
}

func TestRing_ConcurrentPushAndRecent(t *testing.T) {
	t.Parallel()
	r := NewRing(100)

	var wg sync.WaitGroup
	// Writers.
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				r.Push(Event{Name: "concurrent"})
			}
		}()
	}
	// Readers.
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 100; j++ {
				_ = r.Recent(0)
				_ = r.Since(0)
				_ = r.Len()
			}
		}()
	}
	wg.Wait()

	// Should not have panicked or data-raced. The ring is full (1000
	// pushes into a 100-slot ring), so Len() == 100.
	if r.Len() != 100 {
		t.Errorf("Len() = %d after concurrent writes, want 100", r.Len())
	}
}
