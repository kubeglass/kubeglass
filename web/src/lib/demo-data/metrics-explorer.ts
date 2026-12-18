// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Metrics explorer (PromQL presets & query results).
 */
import type { QueryPreset } from "@/hooks/observability/usePromQuery";

import { demoPodMetrics } from "./top-resources";

/**
 * Ten of the server's presets, as it sends them (internal/api/promquery_handlers.go),
 * including the guided start's picks.
 */
function demoQueryPresets(): QueryPreset[] {
  return [
    { id: "cluster-cpu-usage", name: "Cluster CPU usage", description: "Overall cluster CPU utilization percentage", query: '100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)', type: "range", category: "Cluster", tags: ["sre", "ops"], complexity: "basic" },
    { id: "pod-cpu-usage-top-10", name: "Pod CPU usage (top 10)", description: "Top 10 pods by CPU usage", query: 'topk(10, sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!=""}[5m])))', type: "instant", category: "Pods", tags: ["sre", "dev", "ops"], complexity: "basic" },
    { id: "container-restarts", name: "Container restarts", description: "Containers with most restarts in the last hour", query: 'topk(10, increase(kube_pod_container_status_restarts_total[1h]))', type: "instant", category: "Pods", tags: ["sre", "dev", "ops"], complexity: "basic" },
    { id: "crashloopbackoff-pods", name: "CrashLoopBackOff pods", description: "Pods in CrashLoopBackOff state", query: 'kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff"} == 1', type: "instant", category: "Pods", tags: ["sre", "dev", "ops"], complexity: "basic" },
    { id: "network-rx-per-pod", name: "Network Rx per pod", description: "Bytes received per second (top 10)", query: 'topk(10, sum by (namespace, pod) (rate(container_network_receive_bytes_total[5m])))', type: "range", category: "Network", tags: ["sre", "ops"], complexity: "basic" },
    { id: "api-request-latency-p99", name: "API request latency p99", description: "99th percentile API request latency", query: 'histogram_quantile(0.99, sum by (le, verb) (rate(apiserver_request_duration_seconds_bucket[5m])))', type: "range", category: "API Server", tags: ["sre"], complexity: "intermediate" },
    { id: "dns-query-rate", name: "DNS query rate", description: "CoreDNS queries per second by type", query: 'sum by (type) (rate(coredns_dns_requests_total[5m]))', type: "range", category: "CoreDNS", tags: ["sre", "dev", "ops"], complexity: "basic" },
    { id: "pvc-almost-full-85", name: "PVC almost full (>85%)", description: "PVCs with usage above 85%", query: '(kubelet_volume_stats_used_bytes / kubelet_volume_stats_capacity_bytes) * 100 > 85', type: "instant", category: "Storage", tags: ["sre", "ops"], complexity: "basic" },
    { id: "error-rate-red", name: "Error rate (RED)", description: "HTTP 5xx error rate across services", query: 'sum(rate(http_requests_total{code=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) * 100', type: "range", category: "SLOs & Reliability", tags: ["sre", "dev"], complexity: "intermediate" },
    { id: "idle-cpu-requested-but-unused", name: "Idle CPU (requested but unused)", description: "CPU cores requested but not used cluster-wide", query: 'sum(kube_pod_container_resource_requests{resource="cpu"}) - sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))', type: "range", category: "Resource Efficiency", tags: ["finops"], complexity: "intermediate" },
  ];
}

/**
 * The result every demo query gets: CPU cores by namespace over time, built
 * around the same per-namespace usage the cost and top pages show.
 */
function demoPromQueryResponse() {
  const byNs = new Map<string, number>();
  for (const m of demoPodMetrics()) byNs.set(m.namespace, (byNs.get(m.namespace) ?? 0) + m.cpuCores);
  const top = [...byNs].sort((a, b) => b[1] - a[1]).slice(0, 4);

  const now = Date.now();
  const series = top.map(([namespace, cores], n) => ({
    labels: { namespace },
    points: Array.from({ length: 30 }, (_, i) => ({
      timestamp: new Date(now - (29 - i) * 60_000).toISOString(),
      // A gentle, repeatable wobble around the current usage.
      value: Math.round(cores * (1 + 0.12 * Math.sin((i + n * 7) / 4)) * 1000) / 1000,
    })),
  }));

  return {
    resultType: "matrix" as const,
    series,
    stats: { executionTimeMs: 42, source: "prometheus" },
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/metrics/query/presets", () => demoQueryPresets()],
  ["/api/v1/metrics/query", () => demoPromQueryResponse()],
];
