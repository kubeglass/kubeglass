// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/prometheus/common/model"
	"golang.org/x/sync/errgroup"
)

// Usage history from Prometheus, on the same grid and in the same shape as
// the HistoryStore's: cAdvisor's container_cpu_usage_seconds_total as a
// rate and container_memory_working_set_bytes at its peak in each step.

// promWindow is the range a rate or a peak is taken over for step: the step,
// and at least two minutes so a 30 s or 1 min scrape has samples in it.
func promWindow(step time.Duration) string {
	w := max(step, 2*time.Minute)
	return fmt.Sprintf("%dm", int(w/time.Minute))
}

// containerSelector selects the containers of the pods in namespace that
// pod names (exactly) or podRegex matches.
func containerSelector(metric, namespace, pod, podRegex string) *PromQLSelector {
	s := PromQL(metric).Where("namespace", namespace).WhereNot("container", "").WhereNot("container", "POD")
	if podRegex != "" {
		return s.Matches("pod", podRegex)
	}
	return s.Where("pod", pod)
}

// usageQueries returns the CPU and memory queries, summed by labels.
func usageQueries(namespace, pod, podRegex string, step time.Duration, by []string) (cpu, mem string) {
	w := promWindow(step)
	cpuSel := containerSelector("container_cpu_usage_seconds_total", namespace, pod, podRegex)
	memSel := containerSelector("container_memory_working_set_bytes", namespace, pod, podRegex)
	cpuExpr := cpuSel.Rate(w)
	memExpr := "max_over_time(" + memSel.Build() + "[" + w + "])"
	if len(by) == 0 {
		return Sum(cpuExpr), Sum(memExpr)
	}
	return SumBy(by, cpuExpr), SumBy(by, memExpr)
}

// queryWindow runs a range query on w's grid and returns its series.
func (pc *PrometheusClient) queryWindow(ctx context.Context, query string, w HistoryWindow) ([]TimeSeries, error) {
	end := w.Start.Add(time.Duration(w.Points-1) * w.Step)
	return pc.QueryRange(ctx, query, w.Start, end, w.Step)
}

// fill puts a series' points into dst at their place on w's grid.
func fill(dst []float64, ts TimeSeries, w HistoryWindow) {
	for _, p := range ts.Points {
		i := int(math.Round(float64(p.Timestamp.Sub(w.Start)) / float64(w.Step)))
		if i >= 0 && i < len(dst) && !math.IsNaN(p.Value) && !math.IsInf(p.Value, 0) {
			dst[i] = p.Value
		}
	}
}

// ContainerUsageRange returns a pod's usage per container on w.
func (pc *PrometheusClient) ContainerUsageRange(ctx context.Context, namespace, pod string, w HistoryWindow) (map[string]UsageSeries, error) {
	cpuQ, memQ := usageQueries(namespace, pod, "", w.Step, []string{"container"})
	var cpu, mem []TimeSeries
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() (err error) { cpu, err = pc.queryWindow(gctx, cpuQ, w); return err })
	g.Go(func() (err error) { mem, err = pc.queryWindow(gctx, memQ, w); return err })
	if err := g.Wait(); err != nil {
		return nil, err
	}
	out := map[string]UsageSeries{}
	get := func(name string) UsageSeries {
		u, ok := out[name]
		if !ok {
			u = newUsageSeries(w.Points)
			out[name] = u
		}
		return u
	}
	for _, ts := range cpu {
		fill(get(ts.Labels["container"]).CPU, ts, w)
	}
	for _, ts := range mem {
		fill(get(ts.Labels["container"]).Memory, ts, w)
	}
	return out, nil
}

// PodsUsageRange returns the summed usage on w of the pods in namespace
// whose names podRegex matches. podRegex is an RE2 expression that matches
// whole names, as Prometheus anchors it.
func (pc *PrometheusClient) PodsUsageRange(ctx context.Context, namespace, podRegex string, w HistoryWindow) (UsageSeries, error) {
	cpuQ, memQ := usageQueries(namespace, "", podRegex, w.Step, nil)
	u := newUsageSeries(w.Points)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		list, err := pc.queryWindow(gctx, cpuQ, w)
		for _, ts := range list {
			fill(u.CPU, ts, w)
		}
		return err
	})
	g.Go(func() error {
		list, err := pc.queryWindow(gctx, memQ, w)
		for _, ts := range list {
			fill(u.Memory, ts, w)
		}
		return err
	})
	return u, g.Wait()
}

// ContainerPercentiles returns the q-th quantile of each container's CPU and
// memory over the span before now, sampled every five minutes, for the
// containers in namespaces (every namespace when empty).
func (pc *PrometheusClient) ContainerPercentiles(ctx context.Context, namespaces []string, q float64, span time.Duration) (map[ContainerRef]UsagePercentile, error) {
	for _, ns := range namespaces {
		if err := SanitizePromQLLabelValue(ns, "namespace"); err != nil {
			return nil, err
		}
	}
	sel := func(metric string) string {
		s := PromQL(metric).WhereNot("container", "").WhereNot("container", "POD")
		if len(namespaces) > 0 {
			s = s.Matches("namespace", strings.ReplaceAll(strings.Join(namespaces, "|"), ".", `\.`))
		}
		return s.Build()
	}
	by := []string{"namespace", "pod", "container"}
	sub := fmt.Sprintf("[%dm:5m]", int(span/time.Minute))
	qs := fmt.Sprintf("%g", q)
	cpuQ := "quantile_over_time(" + qs + ", " + SumBy(by, "rate("+sel("container_cpu_usage_seconds_total")+"[5m])") + sub + ")"
	memQ := "quantile_over_time(" + qs + ", " + SumBy(by, sel("container_memory_working_set_bytes")) + sub + ")"
	countQ := "count_over_time(" + SumBy(by, sel("container_memory_working_set_bytes")) + sub + ")"

	out := map[ContainerRef]UsagePercentile{}
	var results [3][]InstantSample
	g, gctx := errgroup.WithContext(ctx)
	for i, query := range []string{cpuQ, memQ, countQ} {
		g.Go(func() (err error) { results[i], err = pc.instantSamples(gctx, query); return err })
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	ref := func(l map[string]string) ContainerRef {
		return ContainerRef{Namespace: l["namespace"], Pod: l["pod"], Container: l["container"]}
	}
	for _, s := range results[2] {
		out[ref(s.Labels)] = UsagePercentile{Minutes: int(s.Value) * 5}
	}
	for _, s := range results[0] {
		if p, ok := out[ref(s.Labels)]; ok {
			p.CPUCores = s.Value
			out[ref(s.Labels)] = p
		}
	}
	for _, s := range results[1] {
		if p, ok := out[ref(s.Labels)]; ok {
			p.MemoryBytes = s.Value
			out[ref(s.Labels)] = p
		}
	}
	return out, nil
}

// InstantSample is one series of an instant query's result.
type InstantSample struct {
	Labels map[string]string
	Value  float64
}

func (pc *PrometheusClient) instantSamples(ctx context.Context, query string) ([]InstantSample, error) {
	v, err := pc.QueryInstant(ctx, query)
	if err != nil {
		return nil, err
	}
	var out []InstantSample
	for _, s := range vectorOf(v) {
		labels := make(map[string]string, len(s.Metric))
		for k, val := range s.Metric {
			labels[string(k)] = string(val)
		}
		out = append(out, InstantSample{Labels: labels, Value: float64(s.Value)})
	}
	return out, nil
}

func vectorOf(v model.Value) model.Vector {
	if vec, ok := v.(model.Vector); ok {
		return vec
	}
	return nil
}
