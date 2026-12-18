// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"math"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"
)

// promRecording answers range and instant queries and records them.
type promRecording struct {
	mu      sync.Mutex
	queries []string
	ranges  []v1.Range
	answer  func(query string, r v1.Range) model.Value
}

func (p *promRecording) client() *PrometheusClient {
	return newTestPrometheusClient(&mockV1API{
		QueryRangeFunc: func(_ context.Context, q string, r v1.Range, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			p.mu.Lock()
			p.queries, p.ranges = append(p.queries, q), append(p.ranges, r)
			p.mu.Unlock()
			return p.answer(q, r), nil, nil
		},
		QueryFunc: func(_ context.Context, q string, _ time.Time, _ ...v1.Option) (model.Value, v1.Warnings, error) {
			p.mu.Lock()
			p.queries = append(p.queries, q)
			p.mu.Unlock()
			return p.answer(q, v1.Range{}), nil, nil
		},
	})
}

func stream(labels model.Metric, start time.Time, step time.Duration, values ...float64) *model.SampleStream {
	s := &model.SampleStream{Metric: labels}
	for i, v := range values {
		s.Values = append(s.Values, model.SamplePair{Timestamp: model.TimeFromUnixNano(start.Add(time.Duration(i) * step).UnixNano()), Value: model.SampleValue(v)})
	}
	return s
}

func TestContainerUsageRange(t *testing.T) {
	t.Parallel()
	w := HistoryWindow{Start: base, Step: time.Minute, Points: 3}
	p := &promRecording{answer: func(q string, r v1.Range) model.Value {
		if strings.Contains(q, "container_cpu") {
			// The second minute is missing.
			s := stream(model.Metric{"container": "app"}, r.Start, 2*r.Step, 0.1, 0.3)
			return model.Matrix{s}
		}
		return model.Matrix{
			stream(model.Metric{"container": "app"}, r.Start, r.Step, 100, 110, 120),
			stream(model.Metric{"container": "proxy"}, r.Start, r.Step, 10, 10, 10),
		}
	}}
	got, err := p.client().ContainerUsageRange(context.Background(), "shop", "web-1", w)
	if err != nil {
		t.Fatal(err)
	}
	near(t, "app cpu 0", got["app"].CPU[0], 0.1)
	near(t, "app cpu 1", got["app"].CPU[1], math.NaN())
	near(t, "app cpu 2", got["app"].CPU[2], 0.3)
	near(t, "app memory 2", got["app"].Memory[2], 120)
	near(t, "proxy cpu", got["proxy"].CPU[0], math.NaN())
	near(t, "proxy memory", got["proxy"].Memory[1], 10)

	if len(p.ranges) != 2 || !p.ranges[0].Start.Equal(base) || !p.ranges[0].End.Equal(base.Add(2*time.Minute)) || p.ranges[0].Step != time.Minute {
		t.Fatalf("ranges = %+v", p.ranges)
	}
	for _, q := range p.queries {
		for _, want := range []string{`namespace="shop"`, `pod="web-1"`, `container!=""`, `container!="POD"`, "sum by (container)", "[2m]"} {
			if !strings.Contains(q, want) {
				t.Errorf("query %s lacks %s", q, want)
			}
		}
	}
}

func TestPodsUsageRangeSumsByRegex(t *testing.T) {
	t.Parallel()
	w := HistoryWindow{Start: base, Step: 5 * time.Minute, Points: 2}
	p := &promRecording{answer: func(_ string, r v1.Range) model.Value {
		return model.Matrix{stream(model.Metric{}, r.Start, r.Step, 1, 2)}
	}}
	got, err := p.client().PodsUsageRange(context.Background(), "shop", `web\-7c9f-[a-z0-9]{5}`, w)
	if err != nil {
		t.Fatal(err)
	}
	near(t, "cpu", got.CPU[1], 2)
	near(t, "memory", got.Memory[0], 1)
	for _, q := range p.queries {
		if !strings.HasPrefix(q, "sum(") || !strings.Contains(q, `pod=~"web\\-7c9f-[a-z0-9]{5}"`) || !strings.Contains(q, "[5m]") {
			t.Errorf("query = %s", q)
		}
	}
}

func TestPrometheusContainerPercentiles(t *testing.T) {
	t.Parallel()
	labels := model.Metric{"namespace": "shop", "pod": "web-1", "container": "app"}
	p := &promRecording{answer: func(q string, _ v1.Range) model.Value {
		switch {
		case strings.HasPrefix(q, "count_over_time"):
			return model.Vector{&model.Sample{Metric: labels, Value: 72}}
		case strings.Contains(q, "container_cpu"):
			return model.Vector{&model.Sample{Metric: labels, Value: 0.25}}
		default:
			return model.Vector{&model.Sample{Metric: labels, Value: 300 << 20}}
		}
	}}
	got, err := p.client().ContainerPercentiles(context.Background(), []string{"shop", "a.b"}, 0.95, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	want := UsagePercentile{CPUCores: 0.25, MemoryBytes: 300 << 20, Minutes: 360}
	if got[ContainerRef{"shop", "web-1", "app"}] != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	for _, q := range p.queries {
		if !strings.Contains(q, `namespace=~"shop|a\\.b"`) || !strings.Contains(q, "[1440m:5m]") {
			t.Errorf("query = %s", q)
		}
	}
	if _, err := p.client().ContainerPercentiles(context.Background(), []string{`x"}`}, 0.95, time.Hour); err == nil {
		t.Error("a namespace with quotes should be refused")
	}
}
