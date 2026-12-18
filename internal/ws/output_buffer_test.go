// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"strings"
	"sync"
	"testing"
)

// OutputRingBuffer tests

func TestOutputRingBuffer_DefaultCapacity(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(0)
	if rb.cap != defaultRingBufferCapacity {
		t.Fatalf("expected default capacity %d, got %d", defaultRingBufferCapacity, rb.cap)
	}
}

func TestOutputRingBuffer_NegativeCapacity(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(-1)
	if rb.cap != defaultRingBufferCapacity {
		t.Fatalf("expected default capacity %d, got %d", defaultRingBufferCapacity, rb.cap)
	}
}

func TestOutputRingBuffer_PushAndLines(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(5)
	rb.Push("a")
	rb.Push("b")
	rb.Push("c")

	lines := rb.Lines()
	if len(lines) != 3 {
		t.Fatalf("expected 3 lines, got %d", len(lines))
	}
	want := []string{"a", "b", "c"}
	for i, l := range lines {
		if l != want[i] {
			t.Errorf("line[%d] = %q, want %q", i, l, want[i])
		}
	}
}

func TestOutputRingBuffer_Wrap(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(3)
	for _, l := range []string{"a", "b", "c", "d", "e"} {
		rb.Push(l)
	}

	if rb.Len() != 3 {
		t.Fatalf("expected len 3, got %d", rb.Len())
	}
	lines := rb.Lines()
	want := []string{"c", "d", "e"}
	for i, l := range lines {
		if l != want[i] {
			t.Errorf("line[%d] = %q, want %q", i, l, want[i])
		}
	}
}

func TestOutputRingBuffer_PushBytes(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(10)
	rb.PushBytes([]byte("line1\nline2\nline3"))

	lines := rb.Lines()
	if len(lines) != 3 {
		t.Fatalf("expected 3 lines, got %d: %v", len(lines), lines)
	}
	if lines[0] != "line1" || lines[1] != "line2" || lines[2] != "line3" {
		t.Errorf("unexpected lines: %v", lines)
	}
}

func TestOutputRingBuffer_PushBytesSkipsEmpty(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(10)
	rb.PushBytes([]byte("a\n\nb\n"))

	lines := rb.Lines()
	// Empty lines between newlines should be skipped.
	if len(lines) != 2 {
		t.Fatalf("expected 2 lines (empty skipped), got %d: %v", len(lines), lines)
	}
}

func TestOutputRingBuffer_String(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(5)
	rb.Push("hello")
	rb.Push("world")

	got := rb.String()
	if got != "hello\nworld" {
		t.Errorf("String() = %q, want %q", got, "hello\nworld")
	}
}

func TestOutputRingBuffer_EmptyLen(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(5)
	if rb.Len() != 0 {
		t.Fatalf("expected len 0, got %d", rb.Len())
	}
	lines := rb.Lines()
	if len(lines) != 0 {
		t.Fatalf("expected 0 lines, got %d", len(lines))
	}
}

func TestOutputRingBuffer_ConcurrentSafety(t *testing.T) {
	t.Parallel()
	rb := NewOutputRingBuffer(50)
	var wg sync.WaitGroup

	for w := range 4 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := range 50 {
				rb.Push(strings.Repeat("x", id*50+i))
			}
		}(w)
	}

	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				rb.Lines()
				rb.Len()
			}
		}()
	}

	wg.Wait()
	if rb.Len() > 50 {
		t.Fatalf("len %d exceeds capacity 50", rb.Len())
	}
}

// sanitizeTmuxSessionName tests

func TestSanitizeTmuxSessionName(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  string
	}{
		{"simple", "simple"},
		{"with.dot", "with-dot"},
		{"with:colon", "with-colon"},
		{"dots.and:colons", "dots-and-colons"},
		{"no-change", "no-change"},
		{strings.Repeat("a", 200), strings.Repeat("a", maxTmuxSessionNameLen)},
		{"", ""},
	}

	for _, tc := range tests {
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()
			got := sanitizeTmuxSessionName(tc.input)
			if got != tc.want {
				t.Errorf("sanitizeTmuxSessionName(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

// Connection filter tests

func TestConnection_Subscribe(t *testing.T) {
	t.Parallel()
	c := &Connection{
		Channels: make(map[string]bool),
	}

	c.SubscribeChannel("logs:abc")
	if !c.IsSubscribed("logs:abc") {
		t.Fatal("expected subscribed to logs:abc")
	}
	if c.IsSubscribed("logs:def") {
		t.Fatal("expected not subscribed to logs:def")
	}
}
