// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package telemetry is KubeGlass's OpenTelemetry tracing: with
// KUBEGLASS_OTEL_ENABLED and an OTLP endpoint, InitTracer sets up a
// TracerProvider that exports over OTLP gRPC; otherwise every tracing
// function is a no-op.
package telemetry
