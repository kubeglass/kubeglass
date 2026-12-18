// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"strings"
	"sync"
)

// OutputRingBuffer - fixed-capacity line buffer for terminal scrollback.

// defaultRingBufferCapacity is the maximum number of lines retained in the
// output ring buffer. 10 000 lines covers most interactive sessions while
// keeping memory usage well under 10 MB even for wide terminals.
const defaultRingBufferCapacity = 10000

// OutputRingBuffer is a fixed-capacity circular buffer that retains the most
// recent terminal output lines. When the buffer is full, the oldest line is
// overwritten. All methods are safe for concurrent use.
type OutputRingBuffer struct {
	mu    sync.Mutex
	lines []string
	head  int  // index of the next write position
	full  bool // true once the buffer has wrapped at least once
	cap   int  // maximum number of lines
}

// NewOutputRingBuffer allocates a ring buffer that retains up to capacity lines.
// If capacity is ≤ 0, defaultRingBufferCapacity is used.
func NewOutputRingBuffer(capacity int) *OutputRingBuffer {
	if capacity <= 0 {
		capacity = defaultRingBufferCapacity
	}
	return &OutputRingBuffer{
		lines: make([]string, capacity),
		cap:   capacity,
	}
}

// Push appends a line to the ring buffer. If the buffer is full, the oldest
// line is silently discarded.
func (rb *OutputRingBuffer) Push(line string) {
	rb.mu.Lock()
	defer rb.mu.Unlock()

	rb.lines[rb.head] = line
	rb.head = (rb.head + 1) % rb.cap
	if rb.head == 0 && !rb.full {
		rb.full = true
	}
}

// PushBytes splits raw terminal output on newline boundaries and pushes each
// resulting line into the buffer. A trailing non-newline-terminated chunk is
// pushed as its own line so no output is lost.
func (rb *OutputRingBuffer) PushBytes(p []byte) {
	lines := strings.Split(string(p), "\n")
	for _, line := range lines {
		if line != "" {
			rb.Push(line)
		}
	}
}

// Lines returns a copy of the buffered lines in chronological order (oldest
// first). The returned slice is safe to mutate.
func (rb *OutputRingBuffer) Lines() []string {
	rb.mu.Lock()
	defer rb.mu.Unlock()

	if !rb.full {
		// Buffer hasn't wrapped - lines[0..head) are valid.
		out := make([]string, rb.head)
		copy(out, rb.lines[:rb.head])
		return out
	}

	// Buffer has wrapped - read from head (oldest) through the end, then
	// from the beginning up to head.
	out := make([]string, rb.cap)
	copy(out, rb.lines[rb.head:])
	copy(out[rb.cap-rb.head:], rb.lines[:rb.head])
	return out
}

func (rb *OutputRingBuffer) String() string {
	return strings.Join(rb.Lines(), "\n")
}

// Len returns the number of lines held.
func (rb *OutputRingBuffer) Len() int {
	rb.mu.Lock()
	defer rb.mu.Unlock()
	if rb.full {
		return rb.cap
	}
	return rb.head
}
