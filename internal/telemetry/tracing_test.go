// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package telemetry

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"go.opentelemetry.io/otel"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

// setupEnabledTracing configures a minimal OTel TracerProvider, so the
// middleware and span helpers run with tracing on and no OTLP collector.
// Tests must call the returned cleanup function.
func setupEnabledTracing(t *testing.T) func() {
	t.Helper()

	tp := sdktrace.NewTracerProvider()
	otel.SetTracerProvider(tp)
	tracingEnabled.Store(1)

	return func() {
		tracingEnabled.Store(0)
		_ = tp.Shutdown(context.Background())
	}
}

// InitTracer - enabled path with valid config

// Note: InitTracer with Enabled=true previously failed due to OTel semconv
// schema URL version mismatch. This has been fixed by avoiding resource.Merge
// and building the resource directly with NewWithAttributes.

// TracingMiddleware - enabled path

func TestTracingMiddleware_Enabled(t *testing.T) {
	cleanup := setupEnabledTracing(t)
	defer cleanup()

	called := false
	handler := TracingMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/v1/pods", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if !called {
		t.Error("expected inner handler to be called when tracing enabled")
	}
	if rec.Code != http.StatusOK {
		t.Errorf("expected 200, got %d", rec.Code)
	}
}

// noopSpan - exercises the zero-cost no-op span methods.

// InitTracer - enabled path (with dummy endpoint, lazy gRPC connection)

func TestInitTracer_Enabled_WithEndpoint(t *testing.T) {
	// InitTracer with a valid endpoint should now succeed since the schema
	// URL conflict has been fixed. The OTLP exporter connects lazily,
	// so no actual collector is needed.
	shutdown, err := InitTracer(TracerConfig{
		Enabled:        true,
		Endpoint:       "localhost:4317",
		Insecure:       true,
		ServiceName:    "test-svc",
		ServiceVersion: "0.0.1",
		SampleRate:     1.0,
	})
	if err != nil {
		t.Fatalf("InitTracer(enabled) unexpected error: %v", err)
	}
	defer func() {
		tracingEnabled.Store(0)
		_ = shutdown(context.Background())
	}()

	if tracingEnabled.Load() != 1 {
		t.Error("expected tracingEnabled to be 1 after init")
	}
}

// InjectTraceResponseHeaders

func TestInjectTraceResponseHeaders_Disabled(t *testing.T) {
	tracingEnabled.Store(0)
	rec := httptest.NewRecorder()
	InjectTraceResponseHeaders(context.Background(), rec)
	if rec.Header().Get("X-Trace-ID") != "" {
		t.Error("expected no X-Trace-ID header when disabled")
	}
}

func TestInjectTraceResponseHeaders_Enabled(t *testing.T) {
	cleanup := setupEnabledTracing(t)
	defer cleanup()

	ctx, span := otel.Tracer("test").Start(context.Background(), "test-inject")
	defer span.End()

	rec := httptest.NewRecorder()
	InjectTraceResponseHeaders(ctx, rec)

	traceID := rec.Header().Get("X-Trace-ID")
	spanID := rec.Header().Get("X-Span-ID")
	serverTiming := rec.Header().Get("Server-Timing")

	if traceID == "" {
		t.Error("expected X-Trace-ID header")
	}
	if spanID == "" {
		t.Error("expected X-Span-ID header")
	}
	if serverTiming == "" {
		t.Error("expected Server-Timing header")
	}
}
