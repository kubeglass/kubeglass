// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"errors"
	"testing"
	"time"
)

func TestPromQL_Build_NoMatchers(t *testing.T) {
	t.Parallel()
	got := PromQL("up").Build()
	if got != "up" {
		t.Errorf("Build() = %q, want %q", got, "up")
	}
}

func TestPromQL_Build_SingleMatcher(t *testing.T) {
	t.Parallel()
	got := PromQL("container_cpu_usage_seconds_total").
		Where("namespace", "default").
		Build()
	want := `container_cpu_usage_seconds_total{namespace="default"}`
	if got != want {
		t.Errorf("Build() = %q, want %q", got, want)
	}
}

func TestPromQL_Build_MultipleMatchers(t *testing.T) {
	t.Parallel()
	got := PromQL("kube_pod_status_phase").
		Where("namespace", "prod").
		Where("phase", "Running").
		Build()
	want := `kube_pod_status_phase{namespace="prod",phase="Running"}`
	if got != want {
		t.Errorf("Build() = %q, want %q", got, want)
	}
}

func TestPromQL_WhereNot(t *testing.T) {
	t.Parallel()
	got := PromQL("up").WhereNot("job", "monitoring").Build()
	want := `up{job!="monitoring"}`
	if got != want {
		t.Errorf("Build() = %q, want %q", got, want)
	}
}

func TestPromQL_WhereIf(t *testing.T) {
	t.Parallel()
	t.Run("non-empty value adds matcher", func(t *testing.T) {
		t.Parallel()
		got := PromQL("up").WhereIf("namespace", "kube-system").Build()
		want := `up{namespace="kube-system"}`
		if got != want {
			t.Errorf("Build() = %q, want %q", got, want)
		}
	})
	t.Run("empty value skips matcher", func(t *testing.T) {
		t.Parallel()
		got := PromQL("up").WhereIf("namespace", "").Build()
		if got != "up" {
			t.Errorf("Build() = %q, want %q", got, "up")
		}
	})
}

func TestPromQL_Where_EscapesSpecialChars(t *testing.T) {
	t.Parallel()
	got := PromQL("metric").Where("label", `value"with\special`).Build()
	want := `metric{label="value\"with\\special"}`
	if got != want {
		t.Errorf("Build() = %q, want %q", got, want)
	}
}

func TestPromQL_Rate(t *testing.T) {
	t.Parallel()
	got := PromQL("http_requests_total").
		Where("handler", "/api").
		Rate("5m")
	want := `rate(http_requests_total{handler="/api"}[5m])`
	if got != want {
		t.Errorf("Rate() = %q, want %q", got, want)
	}
}

func TestPromQL_Rate_NoMatchers(t *testing.T) {
	t.Parallel()
	got := PromQL("up").Rate("1m")
	want := `rate(up[1m])`
	if got != want {
		t.Errorf("Rate() = %q, want %q", got, want)
	}
}

func TestSumBy(t *testing.T) {
	t.Parallel()
	got := SumBy([]string{"namespace", "pod"}, `rate(http_requests_total[5m])`)
	want := `sum by (namespace, pod) (rate(http_requests_total[5m]))`
	if got != want {
		t.Errorf("SumBy() = %q, want %q", got, want)
	}
}

func TestSumBy_SingleLabel(t *testing.T) {
	t.Parallel()
	got := SumBy([]string{"namespace"}, "up")
	want := `sum by (namespace) (up)`
	if got != want {
		t.Errorf("SumBy() = %q, want %q", got, want)
	}
}

func TestSum(t *testing.T) {
	t.Parallel()
	got := Sum("up")
	if got != "sum(up)" {
		t.Errorf("Sum() = %q, want %q", got, "sum(up)")
	}
}

func TestJoinLabels(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name   string
		labels []string
		want   string
	}{
		{"empty", nil, ""},
		{"single", []string{"namespace"}, "namespace"},
		{"multiple", []string{"a", "b", "c"}, "a, b, c"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := joinLabels(tc.labels); got != tc.want {
				t.Errorf("joinLabels(%v) = %q, want %q", tc.labels, got, tc.want)
			}
		})
	}
}

// PromQL Builder - chaining / composition

func TestPromQL_Chaining(t *testing.T) {
	t.Parallel()
	expr := PromQL("container_memory_working_set_bytes").
		Where("namespace", "prod").
		WhereNot("container", "").
		WhereIf("pod", "web-abc").
		Build()
	want := `container_memory_working_set_bytes{namespace="prod",container!="",pod="web-abc"}`
	if expr != want {
		t.Errorf("chained Build() = %q, want %q", expr, want)
	}
}

func TestSumBy_WithRate(t *testing.T) {
	t.Parallel()
	rate := PromQL("container_cpu_usage_seconds_total").
		Where("namespace", "prod").
		Rate("5m")
	got := SumBy([]string{"pod"}, rate)
	want := `sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="prod"}[5m]))`
	if got != want {
		t.Errorf("SumBy+Rate = %q, want %q", got, want)
	}
}

// CircuitBreaker

func TestCircuitBreaker_NewClosed(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(3, time.Second)
	if cb.IsOpen() {
		t.Error("new breaker should not be open")
	}
	if cb.State() != "closed" {
		t.Errorf("State() = %q, want closed", cb.State())
	}
}

func TestCircuitBreaker_Execute_Success(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(3, time.Second)
	err := cb.Execute(func() error { return nil })
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	if cb.State() != "closed" {
		t.Errorf("State() = %q after success, want closed", cb.State())
	}
}

func TestCircuitBreaker_Execute_FailuresBelowThreshold(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(3, time.Second)
	testErr := errors.New("temporary")
	for i := 0; i < 2; i++ {
		err := cb.Execute(func() error { return testErr })
		if !errors.Is(err, testErr) {
			t.Fatalf("Execute should return fn error, got %v", err)
		}
	}
	if cb.IsOpen() {
		t.Error("breaker should not be open below threshold")
	}
}

func TestCircuitBreaker_Execute_OpensAtThreshold(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(3, time.Second)
	testErr := errors.New("fail")
	for i := 0; i < 3; i++ {
		_ = cb.Execute(func() error { return testErr })
	}
	if !cb.IsOpen() {
		t.Error("breaker should be open after reaching threshold")
	}
	if cb.State() != "open" {
		t.Errorf("State() = %q, want open", cb.State())
	}
}

func TestCircuitBreaker_Execute_RejectsWhenOpen(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(1, time.Hour)
	_ = cb.Execute(func() error { return errors.New("fail") })

	err := cb.Execute(func() error { return nil })
	if !errors.Is(err, ErrCircuitOpen) {
		t.Errorf("expected ErrCircuitOpen, got %v", err)
	}
}

func TestCircuitBreaker_HalfOpenAfterCooldown(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(1, 10*time.Millisecond)
	_ = cb.Execute(func() error { return errors.New("fail") })

	if !cb.IsOpen() {
		t.Fatal("expected open after failure")
	}

	// Poll until the cooldown elapses and the probe succeeds.
	deadline := time.After(2 * time.Second)
	for {
		err := cb.Execute(func() error { return nil })
		if err == nil {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("expected probe to succeed after cooldown, got %v", err)
		case <-time.After(5 * time.Millisecond):
		}
	}
	if cb.State() != "closed" {
		t.Errorf("State() = %q after successful probe, want closed", cb.State())
	}
}

func TestCircuitBreaker_HalfOpenFailureReopens(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(1, 10*time.Millisecond)
	_ = cb.Execute(func() error { return errors.New("fail") })

	// Poll until cooldown elapses, then probe with a failure.
	deadline := time.After(2 * time.Second)
	for {
		err := cb.Execute(func() error { return errors.New("still broken") })
		if err == nil || err.Error() == "still broken" {
			break // probe was allowed (half-open state)
		}
		select {
		case <-deadline:
			t.Fatal("circuit breaker never reached half-open state")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if cb.State() != "open" {
		t.Errorf("State() = %q after failed probe, want open", cb.State())
	}
}

func TestCircuitBreaker_SuccessResetsFailureCount(t *testing.T) {
	t.Parallel()
	cb := NewCircuitBreaker(3, time.Second)
	_ = cb.Execute(func() error { return errors.New("fail") })
	_ = cb.Execute(func() error { return errors.New("fail") })
	// 2 failures, now succeed:
	_ = cb.Execute(func() error { return nil })
	// 2 more failures should not open (counter was reset):
	_ = cb.Execute(func() error { return errors.New("fail") })
	_ = cb.Execute(func() error { return errors.New("fail") })
	if cb.IsOpen() {
		t.Error("breaker should not be open - success reset the counter")
	}
}

func TestParseSeverity(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input string
		want  AlertSeverity
	}{
		{"critical", SeverityCritical},
		{"CRITICAL", SeverityCritical},
		{"Critical", SeverityCritical},
		{"warning", SeverityWarning},
		{"WARNING", SeverityWarning},
		{"info", SeverityInfo},
		{"", SeverityInfo},
		{"unknown", SeverityInfo},
	}
	for _, tc := range tests {
		t.Run(tc.input, func(t *testing.T) {
			t.Parallel()
			if got := parseSeverity(tc.input); got != tc.want {
				t.Errorf("parseSeverity(%q) = %q, want %q", tc.input, got, tc.want)
			}
		})
	}
}

func TestSeverityRank(t *testing.T) {
	t.Parallel()
	tests := []struct {
		input AlertSeverity
		want  int
	}{
		{SeverityCritical, 0},
		{SeverityWarning, 1},
		{SeverityInfo, 2},
		{AlertSeverity("other"), 2},
	}
	for _, tc := range tests {
		t.Run(string(tc.input), func(t *testing.T) {
			t.Parallel()
			if got := severityRank(tc.input); got != tc.want {
				t.Errorf("severityRank(%q) = %d, want %d", tc.input, got, tc.want)
			}
		})
	}
}

func TestFirstNonEmpty(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name string
		args []string
		want string
	}{
		{"all empty", []string{"", "", ""}, ""},
		{"first non-empty", []string{"", "hello", "world"}, "hello"},
		{"first arg", []string{"a", "b"}, "a"},
		{"single empty", []string{""}, ""},
		{"no args", nil, ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := firstNonEmpty(tc.args...); got != tc.want {
				t.Errorf("firstNonEmpty(%v) = %q, want %q", tc.args, got, tc.want)
			}
		})
	}
}
