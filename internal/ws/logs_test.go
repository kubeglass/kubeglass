// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"errors"
	"fmt"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// detectUnstructuredLogLevel tests

func TestDetectUnstructuredLogLevel(t *testing.T) {
	t.Parallel()
	tests := []struct {
		line string
		want LogLevel
	}{
		{"[ERROR] something failed", LogLevelError},
		{"[WARN] disk almost full", LogLevelWarn},
		{"[INFO] server started", LogLevelInfo},
		{"[DEBUG] loading config", LogLevelDebug},
		{"2026-01-01 ERROR: connection refused", LogLevelError},
		{"FATAL: cannot bind port", LogLevelError},
		{"PANIC: unexpected nil pointer", LogLevelError},
		{"2026-01-01 WARNING: deprecated API", LogLevelWarn},
		{"2026-01-01 TRACE: entering function", LogLevelDebug},
		{"E0301 10:30:00.000000 main.go:42] error occurred", LogLevelError},
		{"W0115 08:00:00.000000 config.go:10] warning", LogLevelWarn},
		{"I0220 15:04:05.123456 server.go:1] started", LogLevelInfo},
		{"F0301 10:30:00.000000 main.go:42] fatal error", LogLevelError},
		{"D0115 08:00:00.000000 debug.go:10] debug msg", LogLevelDebug},
		{"just a plain log line", LogLevelUnknown},
		{"12345 random numbers", LogLevelUnknown},
		{"", LogLevelUnknown},
	}

	for _, tc := range tests {
		t.Run(tc.line, func(t *testing.T) {
			t.Parallel()
			if got := detectUnstructuredLogLevel(tc.line); got != tc.want {
				t.Errorf("detectUnstructuredLogLevel(%q) = %q, want %q", tc.line, got, tc.want)
			}
		})
	}
}

// normalizeLogLevel tests

func TestNormalizeLogLevel(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  LogLevel
	}{
		{"error", LogLevelError},
		{"ERR", LogLevelError},
		{"FATAL", LogLevelError},
		{"panic", LogLevelError},
		{"CRITICAL", LogLevelError},
		{"CRIT", LogLevelError},
		{"warn", LogLevelWarn},
		{"WARNING", LogLevelWarn},
		{"info", LogLevelInfo},
		{"INFORMATION", LogLevelInfo},
		{"NOTICE", LogLevelInfo},
		{"debug", LogLevelDebug},
		{"TRACE", LogLevelDebug},
		{"VERBOSE", LogLevelDebug},
		{"  INFO  ", LogLevelInfo},
		{"other", LogLevelUnknown},
		{"", LogLevelUnknown},
	}

	for _, tc := range tests {
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()
			if got := normalizeLogLevel(tc.input); got != tc.want {
				t.Errorf("normalizeLogLevel(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

// extractJSONLogLevel tests

func TestExtractJSONLogLevel(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		fields map[string]any
		want   LogLevel
	}{
		{"level=error", map[string]any{"level": "error"}, LogLevelError},
		{"severity=WARN", map[string]any{"severity": "WARN"}, LogLevelWarn},
		{"lvl=info", map[string]any{"lvl": "info"}, LogLevelInfo},
		{"loglevel=debug", map[string]any{"loglevel": "debug"}, LogLevelDebug},
		{"log.level=error", map[string]any{"log.level": "error"}, LogLevelError},
		{"bunyan 50 (error)", map[string]any{"level": float64(50)}, LogLevelError},
		{"bunyan 40 (warn)", map[string]any{"level": float64(40)}, LogLevelWarn},
		{"bunyan 30 (info)", map[string]any{"level": float64(30)}, LogLevelInfo},
		{"bunyan 20 (debug)", map[string]any{"level": float64(20)}, LogLevelDebug},
		{"bunyan 10 (trace)", map[string]any{"level": float64(10)}, LogLevelDebug},
		{"no level key", map[string]any{"msg": "hello"}, LogLevelUnknown},
		{"nil map", nil, LogLevelUnknown},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := extractJSONLogLevel(tc.fields); got != tc.want {
				t.Errorf("extractJSONLogLevel(%v) = %q, want %q", tc.fields, got, tc.want)
			}
		})
	}
}

// numericToLogLevel tests

func TestNumericToLogLevel(t *testing.T) {
	t.Parallel()
	tests := []struct {
		n    float64
		want LogLevel
	}{
		{60, LogLevelError},
		{50, LogLevelError},
		{45, LogLevelWarn},
		{40, LogLevelWarn},
		{30, LogLevelInfo},
		{20, LogLevelDebug},
		{10, LogLevelDebug},
		{5, LogLevelUnknown},
		{0, LogLevelUnknown},
	}

	for _, tc := range tests {
		if got := numericToLogLevel(tc.n); got != tc.want {
			t.Errorf("numericToLogLevel(%v) = %q, want %q", tc.n, got, tc.want)
		}
	}
}

// extractJSONTimestamp tests

func TestExtractJSONTimestamp(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		fields map[string]any
		check  func(time.Time) bool
	}{
		{
			"RFC3339",
			map[string]any{"time": "2026-03-01T10:30:00Z"},
			func(ts time.Time) bool { return ts.Year() == 2026 && ts.Month() == 3 },
		},
		{
			"RFC3339Nano",
			map[string]any{"timestamp": "2026-03-01T10:30:00.123456789Z"},
			func(ts time.Time) bool { return ts.Nanosecond() == 123456789 },
		},
		{
			"@timestamp key",
			map[string]any{"@timestamp": "2026-03-01T10:30:00Z"},
			func(ts time.Time) bool { return ts.Year() == 2026 },
		},
		{
			"unix seconds",
			map[string]any{"ts": float64(1709286600)},
			func(ts time.Time) bool { return ts.Year() == 2024 },
		},
		{
			"unix millis",
			map[string]any{"ts": float64(1709286600000)},
			func(ts time.Time) bool { return ts.Year() == 2024 },
		},
		{
			"unix micros",
			map[string]any{"ts": float64(1709286600000000)},
			func(ts time.Time) bool { return ts.Year() == 2024 },
		},
		{
			"unix nanos",
			map[string]any{"ts": float64(1709286600000000000)},
			func(ts time.Time) bool { return ts.Year() == 2024 },
		},
		{
			"no timestamp",
			map[string]any{"msg": "hello"},
			func(ts time.Time) bool { return ts.IsZero() },
		},
		{
			"nil fields",
			nil,
			func(ts time.Time) bool { return ts.IsZero() },
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := extractJSONTimestamp(tc.fields)
			if !tc.check(got) {
				t.Errorf("extractJSONTimestamp(%v) = %v, failed check", tc.fields, got)
			}
		})
	}
}

// isNonRetriableLogError tests

func TestIsNonRetriableLogError(t *testing.T) {
	t.Parallel()
	tests := []struct {
		err  error
		want bool
	}{
		{nil, false},
		{errors.New("connection reset"), false},
		{errors.New("pod not found"), true},
		{errors.New("container is terminated"), true},
		{errors.New("container \"sidecar\" is not valid for pod"), true},
		{errors.New("container completed"), true},
		{errors.New("ContainerCreating"), true},
		{errors.New("container is waiting to start"), true},
		// As the streamer wraps the API server's answer.
		{fmt.Errorf("failed to open log stream for pod shop/web-1: %w", apierrors.NewForbidden(schema.GroupResource{Resource: "pods/log"}, "web-1", errors.New("user cannot get pods/log"))), true},
		{fmt.Errorf("failed to open log stream for pod shop/web-1: %w", apierrors.NewUnauthorized("token expired")), true},
		{fmt.Errorf("failed to open log stream for pod shop/web-1: %w", apierrors.NewServiceUnavailable("etcd leader changed")), false},
	}

	for _, tc := range tests {
		name := "nil"
		if tc.err != nil {
			name = tc.err.Error()
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			if got := isNonRetriableLogError(tc.err); got != tc.want {
				t.Errorf("isNonRetriableLogError(%v) = %v, want %v", tc.err, got, tc.want)
			}
		})
	}
}

// The kubelet writes a line's timestamp as RFC3339Nano, which drops the
// trailing zeros of its fraction, so it is 20 to 35 bytes long. A short
// line behind a short timestamp kept the timestamp: only lines longer than
// a nine-digit one were split, which made a test fail when its clock's
// nanoseconds ended in 0.
func TestSplitLogTimestamp_EveryRFC3339NanoLength(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		line, rest string
		ok         bool
	}{
		{"2026-10-18T08:14:08.821800000Z back", "back", true},
		{"2026-10-18T08:14:08.8218Z back", "back", true},
		{"2026-10-18T08:14:08Z x", "x", true},
		{"2026-10-18T08:14:08.5Z ", "", true},
		{"2026-10-18T08:14:08.123456789+02:00 hi", "hi", true},
		{"12345 hello", "12345 hello", false},
		{"2026-10-18 not a timestamp", "2026-10-18 not a timestamp", false},
		{"2026-10-18T08:14:08Z", "2026-10-18T08:14:08Z", false},
	} {
		_, rest, ok := splitLogTimestamp(tc.line)
		if rest != tc.rest || ok != tc.ok {
			t.Errorf("splitLogTimestamp(%q) = %q, %v; want %q, %v", tc.line, rest, ok, tc.rest, tc.ok)
		}
	}
}
