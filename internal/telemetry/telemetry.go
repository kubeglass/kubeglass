// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package telemetry

// OpenTelemetry distributed tracing pipeline.
// When KUBEGLASS_OTEL_ENABLED=true and an OTLP endpoint is configured,
// it initializes a TracerProvider with OTLP gRPC export, probabilistic
// sampling, and W3C TraceContext propagation. When disabled, all tracing
// functions are zero-cost no-ops.

import (
	"context"
	"fmt"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog/log"

	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
	"go.opentelemetry.io/otel/trace"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

// Package-level state

// tracingEnabled is an atomic flag that controls whether the tracing
// middleware does any work. When 0 (the default), all tracing
// functions are no-ops with ZERO allocations in the hot path.
//
// We use atomic.Int32 rather than a plain bool to allow safe concurrent
// reads from HTTP handler goroutines without a mutex.
var tracingEnabled atomic.Int32

// Configuration

// TracerConfig holds all configuration needed to initialize the
// OpenTelemetry tracing pipeline. Values are typically sourced from
// environment variables via the config package:
//
//	KUBEGLASS_OTEL_ENABLED       -> Enabled
//	KUBEGLASS_OTEL_ENDPOINT      -> Endpoint
//	KUBEGLASS_OTEL_SERVICE_NAME  -> ServiceName
//	KUBEGLASS_OTEL_SAMPLE_RATE   -> SampleRate
type TracerConfig struct {
	// Enabled controls whether tracing is active. When false (the default),
	// InitTracer installs a no-op pipeline and all middleware / helpers
	// short-circuit immediately.
	Enabled bool

	// Endpoint is the OTLP gRPC collector address, e.g. "tempo.observability:4317".
	// Required when Enabled is true.
	Endpoint string

	// ServiceName is the logical service name reported in traces.
	// Default: "kubeglass".
	ServiceName string

	// ServiceVersion is the running binary version (e.g. "v1.2.3").
	// Injected at build time via ldflags and forwarded here by main.go.
	ServiceVersion string

	// SampleRate controls the probabilistic sampling ratio.
	// 1.0 = sample everything (good for dev/staging).
	// 0.1 = sample 10% of traces (typical production setting).
	// 0.0 = sample nothing (effectively disable tracing).
	// Default: 0.1 (10%).
	SampleRate float64

	// Insecure disables TLS on the gRPC connection to the OTLP collector.
	// Set to true when running the collector on localhost or within a
	// trusted cluster network without mTLS.
	Insecure bool
}

// ShutdownFunc is returned by InitTracer and must be called during graceful
// shutdown to flush pending spans and release resources. The provided
// context should carry a deadline so the caller isn't blocked indefinitely.
//
//	shutdown, err := telemetry.InitTracer(cfg)
//	if err != nil { ... }
//	defer func() {
//		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
//		defer cancel()
//		_ = shutdown(ctx)
//	}()
type ShutdownFunc func(ctx context.Context) error

// InitTracer bootstraps the OpenTelemetry tracing pipeline based on the
// supplied configuration.
//
// When cfg.Enabled is false, a no-op shutdown function is returned and no
// resources are allocated - this is the production-safe default that adds
// zero overhead.
//
// When cfg.Enabled is true, the function configures the OTLP gRPC exporter,
// creates a TracerProvider with probabilistic sampling, and installs W3C
// Trace Context propagation. The returned ShutdownFunc must be called on
// shutdown, or the spans still in the batcher are lost.
func InitTracer(cfg TracerConfig) (ShutdownFunc, error) {
	// Apply defaults for optional fields.
	if cfg.ServiceName == "" {
		cfg.ServiceName = "kubeglass"
	}
	if cfg.SampleRate <= 0 {
		cfg.SampleRate = 0.1 // 10% - safe production default; set KUBEGLASS_OTEL_SAMPLE_RATE=1.0 for dev/staging
	}

	// Disabled path - fast, zero-allocation no-op.
	if !cfg.Enabled {
		log.Info().Msg("telemetry: tracing is disabled (set KUBEGLASS_OTEL_ENABLED=true to enable)")

		// Ensure the atomic flag is off.
		tracingEnabled.Store(0)

		return func(_ context.Context) error {
			// No-op: nothing to flush or close.
			return nil
		}, nil
	}

	// Enabled path - validate configuration.
	if cfg.Endpoint == "" {
		return nil, fmt.Errorf("telemetry: OTLP endpoint is required when tracing is enabled (set KUBEGLASS_OTEL_ENDPOINT)")
	}

	// Build the OTLP gRPC exporter.
	dialOpts := []grpc.DialOption{}
	if cfg.Insecure {
		dialOpts = append(dialOpts, grpc.WithTransportCredentials(insecure.NewCredentials()))
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	exporter, err := otlptracegrpc.New(ctx,
		otlptracegrpc.WithEndpoint(cfg.Endpoint),
		otlptracegrpc.WithDialOption(dialOpts...),
	)
	if err != nil {
		return nil, fmt.Errorf("telemetry: failed to create OTLP exporter: %w", err)
	}

	// Build the resource describing this service.
	// Use resource.NewWithAttributes without Merge to avoid schema URL
	// conflicts between the SDK's internal schema version and semconv/v1.26.0.
	// resource.Default() embeds the SDK's schema URL which may differ from
	// semconv.SchemaURL, causing resource.Merge to fail.
	res := resource.NewWithAttributes(
		semconv.SchemaURL,
		semconv.ServiceName(cfg.ServiceName),
		semconv.ServiceVersion(cfg.ServiceVersion),
	)

	// Build the TracerProvider with probabilistic sampling.
	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exporter),
		sdktrace.WithResource(res),
		sdktrace.WithSampler(sdktrace.TraceIDRatioBased(cfg.SampleRate)),
	)

	// Install the global TracerProvider and W3C TraceContext propagation.
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{},
		propagation.Baggage{},
	))

	// Enable the atomic flag so middleware and span helpers activate.
	tracingEnabled.Store(1)

	log.Info().
		Str("endpoint", cfg.Endpoint).
		Str("service", cfg.ServiceName).
		Float64("sampleRate", cfg.SampleRate).
		Bool("insecure", cfg.Insecure).
		Msg("telemetry: OpenTelemetry tracing enabled")

	return func(ctx context.Context) error {
		tracingEnabled.Store(0)
		return tp.Shutdown(ctx)
	}, nil
}

// TracingMiddleware returns an http.Handler that wraps the provided handler
// with OpenTelemetry span creation and W3C Trace Context propagation.
//
// ZERO OVERHEAD when tracing is disabled. The hot path
// checks an atomic bool and, when tracing is off, immediately delegates to
// the next handler with no allocations, no context wrapping, and no
// deferred calls.
//
// When tracing is enabled, each request gets a server span with standard
// HTTP semantic convention attributes.
func TracingMiddleware(next http.Handler) http.Handler {
	// otelhttp adds the HTTP semantic convention attributes and W3C
	// propagation. The inner handler sets the trace response headers before
	// the body is written, so the frontend can correlate. Spans are named by
	// method: the route isn't known yet, and a raw path would give every
	// object its own span name.
	traced := otelhttp.NewHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		InjectTraceResponseHeaders(r.Context(), w)
		next.ServeHTTP(w, r)
	}), "http.server", otelhttp.WithSpanNameFormatter(func(_ string, r *http.Request) string {
		return r.Method
	}))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Fast path: tracing disabled - direct pass-through.
		if tracingEnabled.Load() == 0 {
			next.ServeHTTP(w, r)
			return
		}
		traced.ServeHTTP(w, r)
	})
}

// InjectTraceResponseHeaders writes trace context headers into the HTTP
// response so the frontend can correlate its requests with backend traces.
// This enables end-to-end trace linking in the UI. Headers:
//   - X-Trace-ID:  32-char hex W3C trace ID
//   - X-Span-ID:   16-char hex span ID
//   - Server-Timing: traceparent;desc="..." (Chrome DevTools integration)
//
// No-op when tracing is disabled.
func InjectTraceResponseHeaders(ctx context.Context, w http.ResponseWriter) {
	if tracingEnabled.Load() == 0 {
		return
	}
	sc := trace.SpanFromContext(ctx).SpanContext()
	if !sc.HasTraceID() {
		return
	}
	traceID := sc.TraceID().String()
	spanID := sc.SpanID().String()
	w.Header().Set("X-Trace-ID", traceID)
	w.Header().Set("X-Span-ID", spanID)
	// Server-Timing exposes the trace ID in Chrome DevTools' Network tab
	// timing breakdown, giving developers instant visibility without
	// switching to a separate tracing tool.
	w.Header().Set("Server-Timing", fmt.Sprintf("traceparent;desc=\"00-%s-%s-01\"", traceID, spanID))
}
