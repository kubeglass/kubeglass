// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { nodeCloud } from "@/lib/node-cloud";

describe("nodeCloud", () => {
  it("reads an EKS node", () => {
    expect(nodeCloud({
      spec: { providerID: "aws:///us-east-1a/i-0abc123" },
      metadata: { labels: {
        "topology.kubernetes.io/region": "us-east-1",
        "topology.kubernetes.io/zone": "us-east-1a",
        "node.kubernetes.io/instance-type": "m6i.large",
        "eks.amazonaws.com/nodegroup": "general",
        "eks.amazonaws.com/capacityType": "SPOT",
      } },
    })).toEqual({ provider: "AWS", instanceId: "i-0abc123", region: "us-east-1", zone: "us-east-1a", instanceType: "m6i.large", pool: "general", capacityType: "spot" });
  });

  it("reads a GKE node and its preemptible label", () => {
    const c = nodeCloud({
      spec: { providerID: "gce://my-project/europe-west1-b/gke-pool-1-abcd" },
      metadata: { labels: { "cloud.google.com/gke-nodepool": "pool-1", "cloud.google.com/gke-preemptible": "true" } },
    });
    expect(c.provider).toBe("Google Cloud");
    expect(c.instanceId).toBe("gke-pool-1-abcd");
    expect(c.pool).toBe("pool-1");
    expect(c.capacityType).toBe("spot");
  });

  it("prefers Karpenter's capacity type and node pool", () => {
    const c = nodeCloud({ metadata: { labels: { "karpenter.sh/capacity-type": "on-demand", "karpenter.sh/nodepool": "default" } } });
    expect(c).toMatchObject({ capacityType: "on-demand", pool: "default", provider: undefined });
  });

  it("names unknown providers by their scheme and says nothing it doesn't know", () => {
    expect(nodeCloud({ spec: { providerID: "acme://rack-4/node-9" }, metadata: { labels: {} } }))
      .toEqual({ provider: "acme", instanceId: "node-9", region: undefined, zone: undefined, instanceType: undefined, pool: undefined, capacityType: undefined });
    expect(nodeCloud({})).toMatchObject({ provider: undefined, instanceId: undefined });
  });
});
