// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { getDemoResponse } from "@/lib/demo-data";

// The demo's crash-looping pod had live usage, which metrics-server has none of for a container that isn't running.
describe("the demo's pod usage", () => {
  const crashing = "notification-svc-8f7e6d5c4-kl012";

  it("has no metrics for a pod whose container is waiting, as metrics-server has none", () => {
    expect(getDemoResponse<{ data: unknown }>(`/api/v1/metrics/namespaces/production/pods/${crashing}`).data).toBeNull();
    const list = getDemoResponse<{ data: Array<{ podName: string }> }>("/api/v1/metrics/namespaces/production/pods").data;
    expect(list.map((p) => p.podName)).not.toContain(crashing);
    expect(list.length).toBeGreaterThan(0);
  });
});
