// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - AlertManager silences & status.
 */
import { ago, envelope, uid } from "./helpers";

function demoSilences() {
  return [
    {
      id: uid(),
      status: { state: "active" as const },
      matchers: [
        { name: "alertname", value: "CPUThrottlingHigh", isRegex: false, isEqual: true },
        { name: "namespace", value: "production", isRegex: false, isEqual: true },
      ],
      startsAt: ago(120),
      endsAt: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      createdBy: "admin@shopkube.io",
      comment: "Known throttling on api-gateway during the load test",
      updatedAt: ago(120),
    },
    {
      id: uid(),
      status: { state: "active" as const },
      matchers: [
        { name: "alertname", value: "KubeJobNotCompleted", isRegex: false, isEqual: true },
        { name: "job_name", value: "weekly-report-.*", isRegex: true, isEqual: true },
      ],
      startsAt: ago(60),
      endsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      createdBy: "sre@shopkube.io",
      comment: "Weekly report job runs long on staging; fix in next deploy",
      updatedAt: ago(60),
    },
    {
      id: uid(),
      status: { state: "expired" as const },
      matchers: [
        { name: "severity", value: "warning", isRegex: false, isEqual: true },
        { name: "namespace", value: "staging", isRegex: false, isEqual: true },
      ],
      startsAt: ago(10080),
      endsAt: ago(4320),
      createdBy: "dev@shopkube.io",
      comment: "Staging load test - silencing warnings",
      updatedAt: ago(10080),
    },
  ];
}

/**
 * Matches AlertmanagerInfo in internal/api/alertmanager_handlers.go: the
 * server finds the alertmanager-0 pod's service, reads /api/v2/status and
 * passes on the version, start time, cluster status and peer count.
 */
function demoAlertManagerStatus() {
  return {
    available: true,
    source: "discovered" as const,
    service: "monitoring/alertmanager-operated:http-web",
    version: "0.28.1",
    // Alertmanager reports uptime as its start time; alertmanager-0 is 14 days old.
    uptime: ago(20160),
    clusterStatus: "ready",
    peers: 1,
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/alertmanager/silences", () => envelope(demoSilences())],
  ["/api/v1/alertmanager/status", () => envelope(demoAlertManagerStatus())],
];
