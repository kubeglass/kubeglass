// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"testing"
	"time"
)

func TestEnvDuration(t *testing.T) {
	const key = "KUBEGLASS_TEST_DURATION"
	const fallback = 7 * time.Second
	cases := []struct {
		raw     string
		atLeast time.Duration
		want    time.Duration
	}{
		{"", 0, fallback},
		{"30s", 0, 30 * time.Second},
		{"1m30s", 0, 90 * time.Second},
		{"45", 0, 45 * time.Second},
		// Zero is zero either way it is written, where zero is allowed.
		{"0", 0, 0},
		{"0s", 0, 0},
		{"0", time.Second, fallback},
		{"0s", time.Second, fallback},
		{"500ms", time.Second, fallback},
		{"1s", time.Second, time.Second},
		{"1", time.Second, time.Second},
		{"-5s", 0, fallback},
		{"-5", 0, fallback},
		{"soon", 0, fallback},
		{"5 s", 0, fallback},
		// Too many seconds for a Duration, and too many for an int64.
		{"9300000000000", 0, fallback},
		{"99999999999999999999", 0, fallback},
		{"9223372036", 0, 9223372036 * time.Second},
	}
	for _, c := range cases {
		t.Setenv(key, c.raw)
		if got := envDuration(key, fallback, c.atLeast); got != c.want {
			t.Errorf("envDuration(%q, at least %v) = %v, want %v", c.raw, c.atLeast, got, c.want)
		}
	}
}

// KUBEGLASS_HEALTH_INTERVAL=0s once reached time.NewTicker(0), which
// panics, and KUBEGLASS_DRAIN_TIMEOUT=0s cut every request at shutdown.
func TestLifecycleDurations_ZeroKeepsTheDefaults(t *testing.T) {
	for _, zero := range []string{"0", "0s"} {
		t.Setenv(envKeyDrainTimeout, zero)
		t.Setenv(envKeyShutdownDelay, zero)
		t.Setenv(envKeyHealthInterval, zero)
		drain, delay, health := lifecycleDurations()
		if drain != defaultShutdownTimeout || delay != 0 || health != defaultHealthCheckInterval {
			t.Errorf("%q: drain %v, delay %v, health %v; want %v, 0s, %v", zero, drain, delay, health, defaultShutdownTimeout, defaultHealthCheckInterval)
		}
	}
	t.Setenv(envKeyDrainTimeout, "55s")
	t.Setenv(envKeyShutdownDelay, "5")
	t.Setenv(envKeyHealthInterval, "1m")
	if drain, delay, health := lifecycleDurations(); drain != 55*time.Second || delay != 5*time.Second || health != time.Minute {
		t.Errorf("drain %v, delay %v, health %v; want 55s, 5s, 1m0s", drain, delay, health)
	}
}
