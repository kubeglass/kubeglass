// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"testing"
	"time"
)

func TestJitterStaysWithinQuarter(t *testing.T) {
	t.Parallel()
	const d = 8 * time.Second
	for range 1000 {
		got := Jitter(d)
		if got < 6*time.Second || got > 10*time.Second {
			t.Fatalf("Jitter(%s) = %s, want within ±25%%", d, got)
		}
	}
}

func TestJitterLeavesTinyDurationsAlone(t *testing.T) {
	t.Parallel()
	for _, d := range []time.Duration{0, -time.Second, 3} {
		if got := Jitter(d); got != d {
			t.Errorf("Jitter(%s) = %s, want unchanged", d, got)
		}
	}
}
